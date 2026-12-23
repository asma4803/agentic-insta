import { createHash, randomUUID } from "crypto";
import { existsSync, readFileSync } from "fs";

import { AIProviderError, trackModelCall, type AIProvider } from "@/lib/ai/provider";
import { getDb, getMeta, setMeta, transaction } from "@/lib/db";
import { TOPICS_FILE } from "@/lib/library/content";
import { parseJsonObject } from "@/lib/validation";
import { MOODS, type CallEvent, type InstagramPage, type Mood } from "@/types/agent";

/**
 * The photographer's topics.md: one free-form Markdown document about what to post. The agent
 * reads it by itself before each plan. When the file has changed since the last good read, one
 * model call turns it into topics, saved with source 'document'. An unchanged file costs nothing.
 */

/** Bump when the extraction prompt or rules change, so the next plan reads the file again. */
const EXTRACTION_VERSION = 2;
const META_KEY = "topics_md";
const MAX_CHARS = 40_000;
const MAX_TOPICS = 30;
/** The photographer's own lines per topic; captions open with one of them. */
const MAX_LINES = 20;
const MAX_LINE_CHARS = 600;

export interface DocumentTopic {
  id: string;
  title: string;
  theme: string;
  idea: string;
  moods: Mood[];
  hooks: string[];
  avoid: string[];
  facts: string[];
  excerpt: string;
}

export interface TopicDocumentResult {
  /** "read": extracted again; "unchanged": the saved topics were current; "missing": no file. */
  outcome: "read" | "unchanged" | "missing" | "failed";
  /** Active document topics after this step. */
  topics: number;
  /** For the plan's data notes: set when the photographer should know something. */
  note: string | null;
}

function fingerprint(text: string): string {
  return createHash("sha256").update(`v${EXTRACTION_VERSION}\n${text}`).digest("hex");
}

interface SavedRow {
  id: string;
  title: string;
}

function activeDocumentTopics(): SavedRow[] {
  return getDb()
    .prepare("SELECT id, title FROM topics WHERE source = 'document' AND status = 'kept' ORDER BY created_at")
    .all() as unknown as SavedRow[];
}

function slug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "topic";
}

const text = (value: unknown, max: number): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

const textList = (value: unknown, maxItems: number, maxChars: number): string[] =>
  Array.isArray(value)
    ? [...new Set(value.map((item) => text(item, maxChars)).filter(Boolean))].slice(0, maxItems)
    : [];

/**
 * Validate the model's topics. Ids it says it reused must belong to a saved document topic;
 * every other topic gets a readable id from its title that no topic uses yet.
 */
export function readDocumentTopics(
  raw: unknown,
  page: Pick<InstagramPage, "themes">,
  savedIds: Set<string>,
  takenIds: Set<string>,
  /** When given, a line is kept only if it appears in the document word for word. */
  document?: string,
): DocumentTopic[] {
  const source = document === undefined ? null : document.replace(/\s+/g, " ");
  const inDocument = (line: string) => source === null || source.includes(line);
  const list = (raw as { topics?: unknown } | null)?.topics;
  if (!Array.isArray(list)) throw new Error("invalid_topics");
  const moods = new Set<string>(MOODS);
  const themes = new Set(page.themes);
  const used = new Set<string>();
  const titles = new Set<string>();
  const topics: DocumentTopic[] = [];

  for (const entry of list.slice(0, MAX_TOPICS)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const title = text(record.title, 80);
    const idea = text(record.idea, 600);
    if (!title || !idea || titles.has(title.toLowerCase())) continue;
    titles.add(title.toLowerCase());

    let id = text(record.id, 80);
    if (!savedIds.has(id) || used.has(id)) {
      const base = `doc-${slug(title)}`;
      id = base;
      for (let n = 2; used.has(id) || (takenIds.has(id) && !savedIds.has(id)); n += 1) id = `${base}-${n}`;
    }
    used.add(id);

    const theme = text(record.theme, 60);
    topics.push({
      id,
      title,
      theme: themes.has(theme) ? theme : "",
      idea,
      moods: textList(record.moods, 5, 20).filter((mood): mood is Mood => moods.has(mood)),
      hooks: textList(record.hooks, MAX_LINES * 2, MAX_LINE_CHARS + 1)
        .filter((line) => line.length <= MAX_LINE_CHARS && inDocument(line))
        .slice(0, MAX_LINES),
      avoid: textList(record.avoid, 8, 160),
      facts: textList(record.facts, 10, 200),
      excerpt: text(record.excerpt, 400),
    });
  }
  return topics;
}

function buildPrompt(document: string, page: InstagramPage, saved: SavedRow[]): string {
  return [
    `You read the photographer's own notes for the Instagram page @${page.handle} (${page.niche}) and turn them into posting topics.`,
    "A topic is a subject the photographer wants to post about: what the photos show and what the posts say.",
    "",
    "Rules:",
    "- Use only what the document says. Never invent places, people, dates, or feelings.",
    "- One topic per distinct subject. Merge notes about the same subject; skip text that is not about what to post.",
    "- title: short, in the photographer's words. If the document has a heading for it, use the heading.",
    "- idea: one or two sentences on what these posts show and say.",
    "- facts: concrete details from the document that a caption could use, such as what a flower is called or where it grows. Copy them faithfully.",
    `- hooks: the photographer's own lines for this subject, each quoted exactly as written: same words, spelling, language and emojis, without any list marker or checkbox. Follow the document's own instructions about which lines may be used. At most ${MAX_LINES}.`,
    "- avoid: things the document says not to do or mention for this subject.",
    `- theme: one of ${page.themes.map((theme) => `"${theme}"`).join(", ")} if one clearly fits, else "".`,
    `- moods: any of ${MOODS.join(", ")} that suit the subject.`,
    "- excerpt: the sentence or two of the document this topic mainly comes from, quoted exactly, at most 300 characters.",
    saved.length
      ? `- These topics were read from an earlier version of the document. If a topic is the same subject as one of them, return its id; otherwise id is null:\n${saved.map((row) => `  ${row.id}: ${row.title}`).join("\n")}`
      : "- id: null for every topic.",
    "",
    'Return JSON: {"topics": [{"id": string|null, "title": string, "theme": string, "idea": string, "moods": string[], "hooks": string[], "avoid": string[], "facts": string[], "excerpt": string}]}',
    "",
    "The document:",
    "<<<",
    document,
    ">>>",
  ].join("\n");
}

function saveDocumentTopics(topics: DocumentTopic[], hash: string) {
  const db = getDb();
  const now = new Date().toISOString();
  transaction(db, () => {
    const keep = new Set(topics.map((topic) => topic.id));
    for (const row of db.prepare("SELECT id FROM topics WHERE source = 'document' AND status = 'kept'").all() as Array<{ id: string }>) {
      if (!keep.has(row.id)) db.prepare("UPDATE topics SET status = 'removed', updated_at = ? WHERE id = ?").run(now, row.id);
    }
    const upsert = db.prepare(
      `INSERT INTO topics (id, source, title, theme, idea, moods, hooks, avoid, facts, excerpt, status, created_at, updated_at)
       VALUES (?, 'document', ?, ?, ?, ?, ?, ?, ?, ?, 'kept', ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         title = excluded.title, theme = excluded.theme, idea = excluded.idea, moods = excluded.moods,
         hooks = excluded.hooks, avoid = excluded.avoid, facts = excluded.facts, excerpt = excluded.excerpt,
         status = 'kept', updated_at = excluded.updated_at
       WHERE topics.source = 'document'`,
    );
    for (const topic of topics) {
      upsert.run(
        topic.id,
        topic.title,
        topic.theme,
        topic.idea,
        JSON.stringify(topic.moods),
        JSON.stringify(topic.hooks),
        JSON.stringify(topic.avoid),
        JSON.stringify(topic.facts),
        topic.excerpt || null,
        now,
        now,
      );
    }
    setMeta(db, META_KEY, hash);
  });
}

function localStep(emit: (event: CallEvent) => void, inputSummary: string, outputSummary: string) {
  const id = `topics-md-${randomUUID()}`;
  const base = { type: "call" as const, id, model: "local", purpose: "Read topics.md", inputSummary };
  emit({ ...base, status: "in_progress" });
  emit({ ...base, status: "completed", outputSummary, durationMs: 0, usage: null });
}

/**
 * Bring the saved document topics in line with content/library/topics.md. Never throws for a
 * bad read: the plan goes on with the topics from the last good read, and the note says so.
 * A missing API key still throws, as everywhere else.
 */
export async function syncTopicDocument(
  provider: AIProvider,
  page: InstagramPage,
  emit: (event: CallEvent) => void,
  file: string = TOPICS_FILE,
): Promise<TopicDocumentResult> {
  const db = getDb();
  const saved = activeDocumentTopics();

  if (!existsSync(file)) {
    if (saved.length > 0) saveDocumentTopics([], fingerprint(""));
    localStep(emit, "content/library/topics.md", "No topics.md: plan without document topics.");
    return {
      outcome: "missing",
      topics: 0,
      note: "There is no content/library/topics.md, so the plan uses only topics the planner proposes.",
    };
  }

  const document = readFileSync(file, "utf8").trim();
  const hash = fingerprint(document);
  if (getMeta(db, META_KEY) === hash) {
    localStep(emit, `${document.length} characters`, `Unchanged since the last read: ${saved.length} topics.`);
    return { outcome: "unchanged", topics: saved.length, note: null };
  }

  if (!document) {
    saveDocumentTopics([], hash);
    localStep(emit, "0 characters", "topics.md is empty: no document topics.");
    return { outcome: "read", topics: 0, note: "content/library/topics.md is empty, so the plan uses only topics the planner proposes." };
  }

  const fallback = (why: string): TopicDocumentResult => ({
    outcome: "failed",
    topics: saved.length,
    note: `topics.md could not be read this time (${why}). ${
      saved.length
        ? `The plan uses the ${saved.length} topic${saved.length === 1 ? "" : "s"} from its last good read.` : "The plan uses only topics the planner proposes."
    }`,
  });

  const clipped = document.length > MAX_CHARS;
  let completion;
  try {
    completion = await trackModelCall(
      { purpose: "Read topics.md", inputSummary: `${document.length} characters, ${saved.length} saved topics`, emit },
      () =>
        provider.generateText({
          prompt: buildPrompt(document.slice(0, MAX_CHARS), page, saved),
          json: true,
          job: "planner",
          maxTokens: 16384,
          // The reply quotes every line of the document; at ~45 tokens a second that can take minutes.
          timeoutMs: 600_000,
        }),
    );
  } catch (error) {
    if (error instanceof AIProviderError && error.kind === "missing_key") throw error;
    return fallback(error instanceof Error ? error.message.replace(/\.$/, "") : "the model call failed");
  }

  let topics: DocumentTopic[];
  try {
    const takenIds = new Set((db.prepare("SELECT id FROM topics").all() as Array<{ id: string }>).map((row) => row.id));
    topics = readDocumentTopics(parseJsonObject(completion.content), page, new Set(saved.map((row) => row.id)), takenIds, document);
  } catch {
    return fallback("the model's reply was not the topics it was asked for");
  }
  if (topics.length === 0) return fallback("no topics were found in it");

  saveDocumentTopics(topics, hash);
  return {
    outcome: "read",
    topics: topics.length,
    note: clipped
      ? `topics.md is long; only its first ${MAX_CHARS.toLocaleString()} characters were read.`
      : null,
  };
}
