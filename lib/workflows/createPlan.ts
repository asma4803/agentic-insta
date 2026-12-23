import { AIProviderError, getAIProvider, type AIProvider } from "@/lib/ai/provider";
import { getDb, transaction } from "@/lib/db";
import { forgetDeletedPhotos, loadImages, loadInstagramPage } from "@/lib/library/content";
import { runPlanner, type PlannedItem } from "@/lib/planner/agent";
import { emptyCopy, writeItemCopy } from "@/lib/planner/captions";
import { buildPageProfile } from "@/lib/planner/pageProfile";
import { syncTopicDocument } from "@/lib/planner/topicDocument";
import { allTopicIds, loadPlanningTopics, saveProposedTopics } from "@/lib/planner/topics";
import { usedCaptions, voiceExamples } from "@/lib/planner/voice";
import { addDays, isValidDay, localDay } from "@/lib/planner/schedule";
import {
  itemLockOwner,
  listApprovedItems,
  retireProposedItems,
  savePlan,
  type NewPlanItem,
} from "@/lib/planner/store";
import { startRun } from "@/lib/runs/store";
import { AgentError, CAPTION_STYLES, type CallEvent, type CaptionStyle, type ImageRecord, type InstagramPage } from "@/types/agent";
import { FEED_FORMATS, PLAN_FORMATS, type Plan, type PlanFormat, type PlanSettings } from "@/types/plan";

export function validatePlanSettings(raw: unknown, timeZone: string): PlanSettings {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new AgentError("The plan settings were not valid.", 400);
  }
  const record = raw as Record<string, unknown>;
  const today = localDay(new Date(), timeZone);

  const startDate = typeof record.startDate === "string" && record.startDate ? record.startDate : addDays(today, 1);
  if (!isValidDay(startDate)) throw new AgentError("Choose a valid start date.", 400);
  if (startDate < today) throw new AgentError("The plan cannot start in the past.", 400);

  const weeks = Number(record.weeks ?? 2);
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 4) {
    throw new AgentError("Plan for 1 to 4 weeks.", 400);
  }
  const postsPerWeek = Number(record.postsPerWeek ?? 3);
  if (!Number.isInteger(postsPerWeek) || postsPerWeek < 1 || postsPerWeek > 7) {
    throw new AgentError("Choose 1 to 7 posts per week.", 400);
  }

  const formats = (Array.isArray(record.formats) ? record.formats : [...PLAN_FORMATS]).filter(
    (format): format is PlanFormat => typeof format === "string" && (PLAN_FORMATS as readonly string[]).includes(format),
  );
  if (!formats.some((format) => FEED_FORMATS.includes(format))) {
    throw new AgentError("Allow at least one feed format: single, carousel, or reel.", 400);
  }

  const style = typeof record.style === "string" ? record.style : "Minimal";
  if (!(CAPTION_STYLES as readonly string[]).includes(style)) {
    throw new AgentError("Choose a caption style.", 400);
  }

  const note = typeof record.note === "string" ? record.note.trim().slice(0, 500) : "";
  return { startDate, weeks, postsPerWeek, formats: [...new Set(formats)], style: style as CaptionStyle, note };
}

/** Counts written by code, so the summary never misstates what the plan contains. */
function factualSummary(
  items: Awaited<ReturnType<typeof runPlanner>>["items"],
  availablePhotos: number,
  settings: PlanSettings,
): string {
  const tally = (values: string[]) =>
    Object.entries(
      values.reduce<Record<string, number>>((acc, value) => ({ ...acc, [value]: (acc[value] ?? 0) + 1 }), {}),
    )
      .map(([value, count]) => `${value} ×${count}`)
      .join(", ");
  const feed = items.filter((item) => FEED_FORMATS.includes(item.format));
  const start = Date.parse(`${settings.startDate}T00:00:00Z`);
  const perWeek = Array.from({ length: settings.weeks }, (_, week) =>
    feed.filter((item) => Math.floor((Date.parse(`${item.slot.day}T00:00:00Z`) - start) / (7 * 86_400_000)) === week).length,
  );
  const used = new Set(items.flatMap((item) => item.photoIds)).size;
  return [
    `${feed.length} feed post${feed.length === 1 ? "" : "s"} (${perWeek.map((n, week) => `week ${week + 1}: ${n}`).join(", ")})` +
      (items.length > feed.length ? ` and ${items.length - feed.length} stor${items.length - feed.length === 1 ? "y" : "ies"}` : "") +
      ".",
    `Formats: ${tally(items.map((item) => item.format))}. Themes: ${tally(items.map((item) => item.topic.theme || "no theme"))}.`,
    `Uses ${used} of ${availablePhotos} available photo${availablePhotos === 1 ? "" : "s"}.`,
  ].join(" ");
}

/** Photo-lock owners of proposals in the current plan; a new plan replaces them, so their photos are fair game. */
function replaceableOwners(): Set<string> {
  const rows = getDb()
    .prepare(
      "SELECT pi.id FROM plan_items pi JOIN plans p ON p.id = pi.plan_id WHERE p.status = 'active' AND pi.status = 'proposed'",
    )
    .all() as Array<{ id: string }>;
  return new Set(rows.map((row) => itemLockOwner(row.id)));
}

/**
 * Write copy for each planned item, in plan order so each caption can avoid the earlier ones.
 * One failed item never loses the plan: it is saved with an issue that says to regenerate.
 * A missing API key is the exception, since every item would fail the same way.
 */
export async function writeCopyForItems(
  provider: AIProvider,
  planned: PlannedItem[],
  context: {
    page: InstagramPage;
    settings: PlanSettings;
    photosById: Map<string, ImageRecord>;
    voiceExamples?: string[];
    /** Captions of approved and posted items, so the photographer's lines are not used twice. */
    usedCaptions?: string[];
  },
  emit: (event: CallEvent) => void,
): Promise<NewPlanItem[]> {
  const { page, settings, photosById } = context;
  const items: NewPlanItem[] = [];
  for (const item of planned) {
    const photos = item.photoIds.map((id) => photosById.get(id)!);
    let copy;
    try {
      copy = await writeItemCopy(
        provider,
        {
          page,
          format: item.format,
          topic: item.topic,
          mood: item.mood,
          style: settings.style,
          photos,
          note: settings.note,
          otherCaptions: items.map((done) => done.copy.caption).filter(Boolean),
          usedCaptions: context.usedCaptions,
          voiceExamples: context.voiceExamples,
        },
        emit,
      );
    } catch (error) {
      if (error instanceof AIProviderError && error.kind === "missing_key") throw error;
      if (!(error instanceof AIProviderError)) console.error("[plan] Copy failed for an item:", error);
      const reason = error instanceof AIProviderError ? error.message : "An unexpected error occurred.";
      copy = emptyCopy(photos, `Copy could not be written: ${reason} Use Regenerate copy to try again.`);
    }
    items.push({
      scheduledAt: item.slot.at,
      format: item.format,
      topicId: item.topic.id,
      topicTitle: item.topic.title,
      mood: item.mood,
      // The copy step may have put the photos in a better sequence.
      imageIds: copy.slides.map((slide) => slide.imageId),
      reasoning: item.reasoning,
      confidence: item.confidence,
      copy,
    });
  }
  return items;
}

export async function createPlan(
  rawSettings: unknown,
  forward: (event: CallEvent) => void,
  provider: AIProvider = getAIProvider(),
): Promise<Plan> {
  const page = loadInstagramPage();
  const settings = validatePlanSettings(rawSettings, page.timezone);
  // A photo deleted from content/library/images/files is never planned.
  forgetDeletedPhotos();
  const replaceable = replaceableOwners();
  const photos = loadImages().filter(
    (image) =>
      // A photo the Instagram sync found on the page is never planned again, even if a proposal holds it.
      image.instagramMediaId === undefined &&
      (image.status === "available" ||
        (image.status === "locked" && image.lockedBy !== undefined && replaceable.has(image.lockedBy))),
  );
  if (photos.length === 0) {
    throw new AgentError("There are no unused photos to plan with. Ingest new photos first.", 409);
  }

  const run = startRun(
    "plan",
    `${settings.weeks} week${settings.weeks === 1 ? "" : "s"} from ${settings.startDate}, ${settings.postsPerWeek} per week, ${settings.style}`,
  );
  const emit = run.emit(forward);
  try {
    // The agent's first step: bring the topics from content/library/topics.md up to date.
    const topicDocument = await syncTopicDocument(provider, page, emit);
    const topics = loadPlanningTopics();
    const profile = buildPageProfile(page, topics);
    if (topicDocument.note) profile.dataNotes.push(topicDocument.note);
    const result = await runPlanner(
      { page, profile, settings, topics, photos, approved: listApprovedItems(), takenTopicIds: allTopicIds() },
      provider,
      emit,
    );

    const items = await writeCopyForItems(
      provider,
      result.items,
      { page, settings, photosById: new Map(photos.map((photo) => [photo.id, photo])), voiceExamples: voiceExamples(), usedCaptions: usedCaptions() },
      emit,
    );

    // Replace the previous proposals and save the new plan in one step.
    const plan = transaction(getDb(), () => {
      retireProposedItems();
      const saved = savePlan({
        settings,
        timezone: page.timezone,
        summary: factualSummary(result.items, photos.length, settings) + (result.summary ? `\n\nPlanner's note: ${result.summary}` : ""),
        dataNotes: profile.dataNotes,
        model: result.model,
        trace: result.trace,
        items,
      });
      saveProposedTopics(saved.id, result.proposedTopics);
      return saved;
    });
    run.finish({ status: "completed", planId: plan.id });
    return plan;
  } catch (error) {
    run.finish({ status: "failed", error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
