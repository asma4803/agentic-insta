import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";

import { AIProviderError, trackModelCall, type AIProvider } from "@/lib/ai/provider";
import { getDb, getMeta, setMeta } from "@/lib/db";
import { PREFERENCES_FILE } from "@/lib/library/content";
import type { CallEvent } from "@/types/agent";
import type { PlanItem } from "@/types/plan";

/**
 * Feedback memory. Every reject (with its reason), caption or time edit, regenerate note and
 * approval is recorded. Before a plan, once enough new feedback has come in, one model call
 * rewrites the learned section of content/library/preferences.md. The planner and the caption
 * writer read the whole file, so the photographer can read it, correct it, or add rules of their own.
 */

export const REJECT_REASONS = ["photo", "topic", "caption", "time", "other"] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];
export type FeedbackKind = "reject" | "approve" | "edit_caption" | "edit_time" | "regenerate";

/** Rewrite the learned section after this many new pieces of feedback. */
export const LEARN_EVERY = 5;
const LEARN_FROM = 80;
const MAX_PREFERENCES_CHARS = 4000;
const META_KEY = "preferences_learned_seq";
const START = "<!-- learned: the agent rewrites this part from your rejections and edits; write your own rules above it -->";
const END = "<!-- /learned -->";

export interface FeedbackRow {
  seq: number;
  kind: FeedbackKind;
  reason: RejectReason | null;
  note: string | null;
  before: string | null;
  after: string | null;
  format: string;
  topicTitle: string;
  imageIds: string[];
  createdAt: string;
}

export function recordFeedback(
  item: Pick<PlanItem, "id" | "format" | "topicTitle" | "imageIds">,
  entry: { kind: FeedbackKind; reason?: RejectReason | null; note?: string | null; before?: string | null; after?: string | null },
) {
  try {
    getDb()
      .prepare(
        `INSERT INTO item_feedback (item_id, kind, reason, note, before, after, format, topic_title, image_ids, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        entry.kind,
        entry.reason ?? null,
        entry.note?.trim().slice(0, 300) || null,
        entry.before?.slice(0, 2200) ?? null,
        entry.after?.slice(0, 2200) ?? null,
        item.format,
        item.topicTitle,
        JSON.stringify(item.imageIds),
        new Date().toISOString(),
      );
  } catch (error) {
    // Feedback is a bonus: never fail the photographer's action over it.
    console.error("[feedback] Could not record feedback:", error);
  }
}

export function listFeedback(limit = 30, afterSeq = 0): FeedbackRow[] {
  const rows = getDb()
    .prepare("SELECT * FROM item_feedback WHERE seq > ? ORDER BY seq DESC LIMIT ?")
    .all(afterSeq, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    seq: row.seq as number,
    kind: row.kind as FeedbackKind,
    reason: (row.reason as RejectReason | null) ?? null,
    note: (row.note as string | null) ?? null,
    before: (row.before as string | null) ?? null,
    after: (row.after as string | null) ?? null,
    format: row.format as string,
    topicTitle: row.topic_title as string,
    imageIds: JSON.parse(row.image_ids as string) as string[],
    createdAt: row.created_at as string,
  }));
}

const REASON_LABEL: Record<RejectReason, string> = {
  photo: "wrong photo",
  topic: "wrong topic",
  caption: "caption off",
  time: "bad time",
  other: "other",
};

/** One line per piece of feedback, for the model. */
export function describeFeedback(row: FeedbackRow): string {
  const what = `${row.format} on "${row.topicTitle}" (${row.imageIds.join(", ")})`;
  const quote = (text: string | null) => (text ? `"${text.replace(/\s+/g, " ").slice(0, 300)}"` : '""');
  switch (row.kind) {
    case "reject":
      return `Rejected a ${what}: ${row.reason ? REASON_LABEL[row.reason] : "no reason given"}${row.note ? `; note: ${row.note}` : ""}.`;
    case "approve":
      return `Approved a ${what}. Caption: ${quote(row.before)}.`;
    case "edit_caption":
      return `Edited the caption of a ${what}. Before: ${quote(row.before)}. After: ${quote(row.after)}.`;
    case "edit_time":
      return `Moved a ${what} from ${row.before} to ${row.after}.`;
    case "regenerate":
      return `Asked for new copy for a ${what}${row.note ? ` with the note: ${row.note}` : ""}. Caption was: ${quote(row.before)}.`;
  }
}

/** The whole preferences file, clipped, for the planner and the caption writer; "" when there is none. */
export function readPreferences(file: string = PREFERENCES_FILE): string {
  if (!existsSync(file)) return "";
  const text = readFileSync(file, "utf8")
    .replace(START, "Learned from the photographer's feedback:")
    .replace(END, "")
    .trim();
  return text.length > MAX_PREFERENCES_CHARS ? `${text.slice(0, MAX_PREFERENCES_CHARS)}…` : text;
}

function splitFile(text: string): { own: string; learned: string } {
  const start = text.indexOf(START);
  const end = text.indexOf(END);
  if (start < 0 || end < start) return { own: text.trimEnd(), learned: "" };
  return { own: `${text.slice(0, start)}${text.slice(end + END.length)}`.trimEnd(), learned: text.slice(start + START.length, end).trim() };
}

const NEW_FILE = [
  "# Preferences",
  "",
  "Rules every plan should follow. The agent reads this whole file before each plan and before writing captions.",
  "Write your own rules here, above the learned section. The agent never changes what you write.",
].join("\n");

export interface LearnResult {
  outcome: "learned" | "not-yet" | "failed";
  newFeedback: number;
  note: string | null;
}

/**
 * Rewrite the learned section of preferences.md when at least LEARN_EVERY new pieces of feedback
 * have come in since the last rewrite. Never throws for a bad call: the plan goes on with the file
 * as it is. A missing API key still throws.
 */
export async function learnPreferences(
  provider: AIProvider,
  emit: (event: CallEvent) => void,
  file: string = PREFERENCES_FILE,
): Promise<LearnResult> {
  const db = getDb();
  const since = Number(getMeta(db, META_KEY) ?? 0);
  const fresh = listFeedback(LEARN_FROM, since);
  if (fresh.length < LEARN_EVERY) return { outcome: "not-yet", newFeedback: fresh.length, note: null };

  const recent = listFeedback(LEARN_FROM);
  const current = existsSync(file) ? readFileSync(file, "utf8") : NEW_FILE;
  const { own, learned } = splitFile(current);
  const prompt = [
    "You keep a short list of what an Instagram photographer wants from their content plans, learned from what they did with past plan items.",
    "Write 3 to 12 bullet points in plain English. Each states one preference and the evidence for it, e.g. \"- Reels of single flowers get rejected for the caption (3 of 4); keep reel captions to the photographer's own line.\"",
    "Rules:",
    "- Only patterns seen at least twice, or anything the photographer wrote in a note. Never guess beyond the feedback.",
    "- Approvals show what works; rejections, edits and notes show what does not.",
    "- When the photographer edited a caption, say what they changed (shorter, removed an emoji, wrote in Roman Urdu, and so on).",
    "- Do not repeat rules the photographer already wrote themselves (below). Do not contradict them.",
    "- Keep earlier learned points that the feedback still supports; drop ones it no longer does.",
    "Return only the bullet points.",
    "",
    "The photographer's own rules:",
    own.replace(/^# Preferences[\s\S]*?learned section\. The agent never changes what you write\./, "").trim() || "(none)",
    "",
    "Learned points so far:",
    learned || "(none)",
    "",
    "Feedback, newest first:",
    ...recent.map((row) => `- ${describeFeedback(row)}`),
  ].join("\n");

  let completion;
  try {
    completion = await trackModelCall(
      { purpose: "Learn from feedback", inputSummary: `${fresh.length} new, ${recent.length} recent pieces of feedback`, emit },
      () => provider.generateText({ prompt, job: "planner", maxTokens: 1500 }),
    );
  } catch (error) {
    if (error instanceof AIProviderError && error.kind === "missing_key") throw error;
    return { outcome: "failed", newFeedback: fresh.length, note: "The learned preferences could not be updated this time; the plan uses them as they were." };
  }

  const bullets = completion.content
    .replace(/<\|channel>[\s\S]*?<channel\|>/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[-*•]\s+\S/.test(line))
    .map((line) => `- ${line.replace(/^[-*•]\s+/, "")}`)
    .slice(0, 12);
  if (bullets.length === 0) {
    return { outcome: "failed", newFeedback: fresh.length, note: "The learned preferences could not be updated this time; the plan uses them as they were." };
  }

  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${own}\n\n${START}\n${bullets.join("\n")}\n${END}\n`);
  setMeta(db, META_KEY, String(recent[0]!.seq));
  return { outcome: "learned", newFeedback: fresh.length, note: null };
}
