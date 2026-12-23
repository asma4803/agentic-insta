import { trackModelCall, type AIProvider } from "@/lib/ai/provider";
import { parseJsonObject } from "@/lib/validation";
import type { CallEvent, ImageRecord, InstagramPage } from "@/types/agent";

import type { PlannedItem } from "@/lib/planner/agent";

/**
 * The critic: a second model call that judges a finished plan as a whole, which the rule checks
 * cannot. It scores the plan 1-10 against the page and the photographer's preferences and names
 * at most four concrete problems. Making and judging are separate calls on purpose.
 */

/** Below this score the planner gets the notes back once to fix the plan. */
export const CRITIC_PASS_SCORE = 7;
const MAX_NOTES = 4;

export interface PlanReview {
  score: number;
  notes: string[];
}

export function readReview(raw: unknown): PlanReview {
  const record = (raw ?? {}) as Record<string, unknown>;
  const score = Number(record.score);
  if (!Number.isFinite(score) || score < 1 || score > 10) throw new Error("invalid_review");
  const notes = Array.isArray(record.notes)
    ? record.notes.filter((note): note is string => typeof note === "string" && note.trim() !== "").map((note) => note.trim().slice(0, 400)).slice(0, MAX_NOTES)
    : [];
  return { score: Math.round(score), notes };
}

export function buildReviewPrompt(input: {
  page: InstagramPage;
  preferences?: string;
  items: PlannedItem[];
  photos: ImageRecord[];
  unusedPhotos: number;
}): string {
  const byId = new Map(input.photos.map((photo) => [photo.id, photo]));
  const items = [...input.items]
    .sort((a, b) => a.slot.at.localeCompare(b.slot.at))
    .map((item) =>
      [
        `${item.ref}: ${item.slot.label}, ${item.format}, topic "${item.topic.title}", mood ${item.mood}`,
        ...item.photoIds.map((id) => {
          const photo = byId.get(id);
          return `   - ${id}: ${photo ? `${photo.description} (strength ${photo.strength ?? "?"}${photo.seriesId ? `, series ${photo.seriesId}` : ""})` : "unknown"}`;
        }),
        `   Planner's reason: ${item.reasoning}`,
      ].join("\n"),
    );
  return [
    `You review a content plan for the Instagram photography page @${input.page.handle} (${input.page.niche}; voice: ${input.page.voice}).`,
    "Judge the plan as a whole, as the photographer would. Rules such as spacing and photo counts are already checked; do not repeat them.",
    "Look for:",
    "- Photos that do not fit their topic, or a weak photo used where a stronger one was free.",
    "- A carousel or reel whose photos do not belong together, or a series split into near-identical singles.",
    "- Too little variety: the same subject, topic or mood again and again.",
    "- Anything that goes against the photographer's preferences.",
    input.preferences ? `\nThe photographer's preferences:\n${input.preferences}\n` : "",
    `The plan (${input.unusedPhotos} other photos were free and unused):`,
    ...items,
    "",
    `Score the plan from 1 (would reject most of it) to 10 (would approve as is). ${CRITIC_PASS_SCORE} or more means good enough to show.`,
    `notes: at most ${MAX_NOTES} concrete problems, each naming the item (e.g. item-2) and what to change. Empty if there are none.`,
    'Return JSON: {"score": number, "notes": string[]}',
  ]
    .filter(Boolean)
    .join("\n");
}

/** Review a finished plan. Returns null when the review could not be made; the plan stands as it is. */
export async function reviewPlan(
  provider: AIProvider,
  input: Parameters<typeof buildReviewPrompt>[0],
  emit: (event: CallEvent) => void,
): Promise<PlanReview | null> {
  try {
    const completion = await trackModelCall(
      { purpose: "Review the plan", inputSummary: `${input.items.length} item(s)`, emit },
      () => provider.generateText({ prompt: buildReviewPrompt(input), json: true, job: "planner", maxTokens: 1200 }),
    );
    return readReview(parseJsonObject(completion.content));
  } catch {
    return null;
  }
}
