import { AIProviderError, getAIProvider, type AIProvider } from "@/lib/ai/provider";
import { getDb, transaction } from "@/lib/db";
import { forgetDeletedPhotos, loadImages, loadInstagramPage } from "@/lib/library/content";
import { runPlanner, type PlannedItem } from "@/lib/planner/agent";
import { emptyCopy, writeItemCopy } from "@/lib/planner/captions";
import { buildPageProfile } from "@/lib/planner/pageProfile";
import { describeFeedback, learnPreferences, listFeedback, readPreferences } from "@/lib/planner/feedback";
import { syncTopicDocument } from "@/lib/planner/topicDocument";
import { allTopicIds, findTopic, loadPlanningTopics, saveProposedTopics } from "@/lib/planner/topics";
import { usedCaptions, voiceExamples } from "@/lib/planner/voice";
import { addDays, isValidDay, localDay, localTime, slotLabel } from "@/lib/planner/schedule";
import {
  getLatestPlan,
  getPlan,
  itemLockOwner,
  listApprovedItems,
  retireProposedItems,
  savePlan,
  type NewPlanItem,
} from "@/lib/planner/store";
import { startRun } from "@/lib/runs/store";
import { AgentError, CAPTION_STYLES, type CallEvent, type CaptionStyle, type ImageRecord, type InstagramPage, type Topic } from "@/types/agent";
import { FEED_FORMATS, PLAN_FORMATS, type ItemCopy, type Plan, type PlanFormat, type PlanItem, type PlanSettings } from "@/types/plan";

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
    `Formats: ${tally(items.map((item) => item.format))}. Topics: ${tally(items.map((item) => item.topic.theme || item.topic.title))}.`,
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
    preferences?: string;
    /**
     * Copy of the items a revision started from, by copyKey: an item with the same format, topic
     * and photos keeps its copy (and the photographer's edits to it), even if it moved to another day.
     */
    keepCopy?: Map<string, ItemCopy>;
  },
  emit: (event: CallEvent) => void,
): Promise<NewPlanItem[]> {
  const { page, settings, photosById } = context;
  const items: NewPlanItem[] = [];
  for (const item of planned) {
    const photos = item.photoIds.map((id) => photosById.get(id)!);
    const key = copyKey(item.format, item.topic.id, item.photoIds);
    let copy = context.keepCopy?.get(key);
    // Each kept copy is used once, so two identical items cannot share a caption.
    context.keepCopy?.delete(key);
    if (!copy) {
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
            preferences: context.preferences,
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
  return buildPlan(
    page,
    settings,
    `${settings.weeks} week${settings.weeks === 1 ? "" : "s"} from ${settings.startDate}, ${settings.postsPerWeek} per week, ${settings.style}`,
    null,
    forward,
    provider,
  );
}

/**
 * Revise the current plan by instruction, e.g. "swap Wednesday for the flower carousel". The
 * planner starts from the plan's proposed items, changes what the instruction needs, and the
 * items it leaves alone keep their copy. Approved and posted items are never touched.
 */
export async function revisePlan(
  planId: string,
  rawInstruction: unknown,
  forward: (event: CallEvent) => void,
  provider: AIProvider = getAIProvider(),
): Promise<Plan> {
  const instruction = typeof rawInstruction === "string" ? rawInstruction.replace(/\s+/g, " ").trim() : "";
  if (instruction.length < 3 || instruction.length > 500) {
    throw new AgentError("Say what to change, in 3 to 500 characters.", 400);
  }
  const plan = getPlan(planId);
  if (!plan || getLatestPlan()?.id !== planId) throw new AgentError("That plan is no longer the current plan.", 404);
  const current = plan.items.filter((item) => item.status === "proposed");
  if (current.length === 0) {
    throw new AgentError("Nothing to revise: every item is approved, posted or rejected. Make a new plan instead.", 409);
  }
  const page = loadInstagramPage();
  const today = localDay(new Date(), page.timezone);
  const settings: PlanSettings = { ...plan.settings, startDate: plan.settings.startDate < today ? today : plan.settings.startDate };
  return buildPlan(page, settings, `Revise: "${instruction}"`, { instruction, items: current }, forward, provider);
}

/** The current plan's proposed items as the planner's own, so it can keep, move or replace them. */
/** What an item's copy depends on: the format, the topic and the set of photos, not the day. */
export function copyKey(format: string, topicId: string, photoIds: string[]): string {
  return `${format}|${topicId}|${[...photoIds].sort().join(",")}`;
}

function toPlannedItems(items: PlanItem[], photos: ImageRecord[], topics: Topic[], timeZone: string): {
  planned: PlannedItem[];
  copyByKey: Map<string, ItemCopy>;
  dropped: string[];
} {
  const photoIds = new Set(photos.map((photo) => photo.id));
  const planned: PlannedItem[] = [];
  const copyByKey = new Map<string, ItemCopy>();
  const dropped: string[] = [];
  for (const item of [...items].sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt))) {
    const at = new Date(item.scheduledAt);
    const day = localDay(at, timeZone);
    const time = localTime(at, timeZone);
    if (!item.imageIds.every((id) => photoIds.has(id))) {
      dropped.push(`${slotLabel(day, time)} (a photo was deleted)`);
      continue;
    }
    const ref = `item-${planned.length + 1}`;
    planned.push({
      ref,
      slot: { id: `${day}T${time}`, at: item.scheduledAt, day, label: slotLabel(day, time) },
      format: item.format,
      photoIds: item.imageIds,
      topic: findTopic(item.topicId) ?? topics.find((topic) => topic.id === item.topicId) ?? {
        id: item.topicId,
        title: item.topicTitle,
        theme: "",
        idea: item.topicTitle,
        moods: [item.mood],
        hooks: [],
        avoid: [],
      },
      mood: item.mood,
      reasoning: item.reasoning,
      confidence: item.confidence,
    });
    copyByKey.set(copyKey(item.format, item.topicId, item.imageIds), item.copy);
  }
  return { planned, copyByKey, dropped };
}

async function buildPlan(
  page: InstagramPage,
  settings: PlanSettings,
  runLabel: string,
  revision: { instruction: string; items: PlanItem[] } | null,
  forward: (event: CallEvent) => void,
  provider: AIProvider,
): Promise<Plan> {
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

  const run = startRun("plan", runLabel);
  const emit = run.emit(forward);
  try {
    // The agent's first step: bring the topics from content/library/topics.md up to date.
    const topicDocument = await syncTopicDocument(provider, page, emit);
    // Then learn from what the photographer did with earlier items, when there is enough new feedback.
    const learned = await learnPreferences(provider, emit);
    const preferences = readPreferences();
    const topics = loadPlanningTopics();
    const profile = buildPageProfile(page, topics);
    if (topicDocument.note) profile.dataNotes.push(topicDocument.note);
    if (learned.note) profile.dataNotes.push(learned.note);
    const current = revision ? toPlannedItems(revision.items, photos, topics, page.timezone) : null;

    const result = await runPlanner(
      {
        page,
        profile,
        settings,
        topics,
        photos,
        approved: listApprovedItems(),
        takenTopicIds: allTopicIds(),
        preferences,
        recentFeedback: listFeedback(30).map(describeFeedback),
        ...(revision && current
          ? {
              revision: {
                instruction: revision.instruction,
                items: current.planned,
                dropped: current.dropped,
              },
            }
          : {}),
      },
      provider,
      emit,
    );

    const items = await writeCopyForItems(
      provider,
      result.items,
      {
        page,
        settings,
        photosById: new Map(photos.map((photo) => [photo.id, photo])),
        voiceExamples: voiceExamples(),
        usedCaptions: usedCaptions(),
        preferences,
        keepCopy: current?.copyByKey,
      },
      emit,
    );

    // Replace the previous proposals and save the new plan in one step.
    const plan = transaction(getDb(), () => {
      retireProposedItems();
      const saved = savePlan({
        settings,
        timezone: page.timezone,
        summary:
          (revision ? `Revised: "${revision.instruction}"\n\n` : "") +
          factualSummary(result.items, photos.length, settings) +
          (result.summary ? `\n\nPlanner's note: ${result.summary}` : "") +
          (result.review ? `\n\nReviewer: ${result.review.score}/10 on the first full draft.` : ""),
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
