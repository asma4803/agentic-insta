import { getAIProvider, type AIProvider } from "@/lib/ai/provider";
import { findImage } from "@/lib/library/images";
import { loadInstagramPage } from "@/lib/library/content";
import { findTopic } from "@/lib/planner/topics";
import { usedCaptions, voiceExamples } from "@/lib/planner/voice";
import { normalizeHashtags } from "@/lib/posts/edits";
import { checkCopy, writeItemCopy, type CaptionRequest } from "@/lib/planner/captions";
import { isValidDay, isValidLocalTime, localToUtc } from "@/lib/planner/schedule";
import { startRun } from "@/lib/runs/store";
import { readPreferences, recordFeedback, REJECT_REASONS, type RejectReason } from "@/lib/planner/feedback";
import { applyItemAction, getItem, getPlan, updateItem, type ItemAction } from "@/lib/planner/store";
import { AgentError, type CallEvent } from "@/types/agent";
import type { ItemCopy, PlanItem } from "@/types/plan";

const ACTIONS: ItemAction[] = ["approve", "reject", "reopen", "posted"];

function captionRequest(item: PlanItem, note?: string): CaptionRequest {
  const page = loadInstagramPage();
  const plan = getPlan(item.planId);
  const topic = findTopic(item.topicId);
  if (!plan || !topic) {
    throw new AgentError("The topic for this item is no longer in the library.", 409);
  }
  const photos = item.imageIds.map((id) => {
    const photo = findImage(id);
    if (!photo) throw new AgentError(`The photo ${id} is no longer in the library.`, 409);
    return photo;
  });
  const otherCaptions = plan.items
    .filter((other) => other.id !== item.id && other.status !== "rejected")
    .map((other) => other.copy.caption)
    .filter(Boolean);
  return {
    page,
    format: item.format,
    topic,
    mood: item.mood,
    style: plan.settings.style,
    photos,
    note,
    otherCaptions,
    usedCaptions: usedCaptions().filter((caption) => caption !== item.copy.caption),
    voiceExamples: voiceExamples(),
    preferences: readPreferences(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One PATCH body: either {action} or edits to the copy and time.
 * Edits re-run the copy checks so the warnings stay current.
 */
export function patchItem(id: string, raw: unknown): PlanItem {
  if (!isRecord(raw)) throw new AgentError("The change was not valid.", 400);

  if (raw.action !== undefined) {
    if (typeof raw.action !== "string" || !ACTIONS.includes(raw.action as ItemAction)) {
      throw new AgentError("Unknown action.", 400);
    }
    const before = getItem(id);
    const updated = applyItemAction(id, raw.action as ItemAction);
    // Approvals and rejections (with their reason) are what later plans learn from.
    if (raw.action === "reject") {
      const reason = REJECT_REASONS.includes(raw.reason as RejectReason) ? (raw.reason as RejectReason) : null;
      recordFeedback(before, { kind: "reject", reason, note: typeof raw.note === "string" ? raw.note : null });
    } else if (raw.action === "approve") {
      recordFeedback(before, { kind: "approve", before: before.copy.caption });
    }
    return updated;
  }

  const item = getItem(id);
  const patch: Parameters<typeof updateItem>[1] = {};

  if (raw.day !== undefined || raw.time !== undefined) {
    const plan = getPlan(item.planId);
    const day = String(raw.day ?? "");
    const time = String(raw.time ?? "");
    if (!plan || !isValidDay(day) || !isValidLocalTime(time)) {
      throw new AgentError("Choose a valid date and time.", 400);
    }
    const at = localToUtc(day, time, plan.timezone);
    if (at.getTime() < Date.now()) throw new AgentError("That time is in the past.", 400);
    patch.scheduledAt = at.toISOString();
  }

  if (raw.copy !== undefined) {
    if (!isRecord(raw.copy)) throw new AgentError("The copy was not valid.", 400);
    const edit = raw.copy;
    const caption = typeof edit.caption === "string" ? edit.caption.trim() : item.copy.caption;
    if (caption.length > 2200) throw new AgentError("Instagram captions are at most 2,200 characters.", 400);
    const slides = Array.isArray(edit.slides)
      ? item.copy.slides.map((slide) => {
          const match = (edit.slides as unknown[]).find(
            (entry) => isRecord(entry) && entry.imageId === slide.imageId,
          ) as Record<string, unknown> | undefined;
          return {
            imageId: slide.imageId,
            text: typeof match?.text === "string" ? match.text.trim().slice(0, 1000) : slide.text,
          };
        })
      : item.copy.slides;
    const copy: ItemCopy = {
      ...item.copy,
      caption,
      hashtags: edit.hashtags !== undefined ? normalizeHashtags(edit.hashtags) : item.copy.hashtags,
      slides,
    };
    if (typeof edit.hook === "string") copy.hook = edit.hook.trim();
    if (typeof edit.reelNotes === "string") copy.reelNotes = edit.reelNotes.trim();
    copy.issues = checkCopy(copy, captionRequest(item));
    patch.copy = copy;
  }

  const updated = updateItem(id, patch);
  if (patch.copy && patch.copy.caption !== item.copy.caption) {
    recordFeedback(item, { kind: "edit_caption", before: item.copy.caption, after: patch.copy.caption });
  }
  if (patch.scheduledAt && patch.scheduledAt !== item.scheduledAt) {
    const timeZone = getPlan(item.planId)?.timezone ?? "UTC";
    const label = (at: string) =>
      new Date(at).toLocaleString("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    recordFeedback(item, { kind: "edit_time", before: label(item.scheduledAt), after: label(patch.scheduledAt) });
  }
  return updated;
}

export async function regenerateCopy(
  id: string,
  note: string,
  emit: (event: CallEvent) => void = () => {},
  provider: AIProvider = getAIProvider(),
): Promise<PlanItem> {
  const item = getItem(id);
  if (item.status === "posted" || item.status === "rejected") {
    throw new AgentError("Only a proposed or approved item can get new copy.", 409);
  }
  const request = captionRequest(item, note.trim().slice(0, 300) || undefined);
  recordFeedback(item, { kind: "regenerate", note: request.note ?? null, before: item.copy.caption });
  const run = startRun("copy", `${item.format} · ${item.topicTitle}${request.note ? ` · "${request.note}"` : ""}`);
  try {
    const copy = await writeItemCopy(provider, request, run.emit(emit));
    const updated = updateItem(id, { copy, imageIds: copy.slides.map((slide) => slide.imageId) });
    run.finish({ status: "completed", planId: item.planId });
    return updated;
  } catch (error) {
    run.finish({ status: "failed", planId: item.planId, error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
