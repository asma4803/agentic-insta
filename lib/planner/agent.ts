import {
  AIProviderError,
  trackModelCall,
  type AIProvider,
  type ChatMessage,
  type ToolCall,
  type ToolSpec,
} from "@/lib/ai/provider";
import type { PageProfile } from "@/lib/planner/pageProfile";
import { timeOfDay, WEEKDAYS } from "@/lib/instagram/review";
import { addDays, buildSlots, localDay, type Slot } from "@/lib/planner/schedule";
import { AgentError, MOODS, type CallEvent, type ImageRecord, type InstagramPage, type Mood, type ReviewGroup, type Topic } from "@/types/agent";
import {
  CONFIDENCE_LEVELS,
  FEED_FORMATS,
  FORMAT_PHOTO_LIMITS,
  PLAN_FORMATS,
  type Confidence,
  type PlanFormat,
  type PlanItem,
  type PlanSettings,
  type PlanTraceStep,
} from "@/types/plan";

// Small models re-list photos and retry refused items; 32 turns leaves room for that and for finish.
const MAX_TURNS = 32;
const MIN_REASONING = 20;

type Emit = (event: CallEvent) => void;

export interface PlannedItem {
  ref: string;
  slot: Slot;
  format: PlanFormat;
  photoIds: string[];
  topic: Topic;
  mood: Mood;
  reasoning: string;
  confidence: Confidence;
}

export interface PlannerResult {
  items: PlannedItem[];
  summary: string;
  trace: PlanTraceStep[];
  model: string;
}

export interface PlannerInput {
  page: InstagramPage;
  profile: PageProfile;
  settings: PlanSettings;
  topics: Topic[];
  /** Photos the plan may use: unused ones, plus those held by proposals this plan replaces. */
  photos: ImageRecord[];
  /** Approved items from earlier plans: their slots and feed days are taken. */
  approved: PlanItem[];
}

interface Session extends PlannerInput {
  slots: Slot[];
  feedTarget: number;
  storyLimit: number;
  items: PlannedItem[];
  nextRef: number;
  finishWarned: boolean;
  summary: string | null;
  trace: PlanTraceStep[];
}

const TOOLS: ToolSpec[] = [
  {
    name: "get_page_profile",
    description:
      "The page's niche, audience, voice, themes, posting history, already scheduled posts, and notes on what data is missing. Read this first.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "list_posting_slots",
    description:
      "Free posting times in the plan window (page time zone). Each slot has an id to use in add_item. Days that already have a feed post are marked.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "list_photos",
    description:
      "Unused photos you may plan with, with their description, themes, moods, and subjects. Optionally filter by theme or mood. Photos already placed in this plan are left out.",
    parameters: {
      type: "object",
      properties: {
        theme: { type: "string", description: "Only photos with this theme." },
        mood: { type: "string", enum: [...MOODS], description: "Only photos that carry this mood." },
      },
      required: [],
    },
  },
  {
    name: "list_topics",
    description: "The photographer's caption topics: id, title, theme, idea, and the moods each suits.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "add_item",
    description:
      "Put one post in the plan. Photo counts: single 1, carousel 2-10, story 1-3, reel 3-10 (a photo slideshow). At least one photo must have the topic's theme. Do not write captions; they are written afterwards.",
    parameters: {
      type: "object",
      properties: {
        slot: { type: "string", description: "A slot id from list_posting_slots." },
        format: { type: "string", enum: [...PLAN_FORMATS] },
        photoIds: { type: "array", items: { type: "string" }, description: "Photo ids, in the order they should appear." },
        topicId: { type: "string" },
        mood: { type: "string", enum: [...MOODS] },
        reasoning: {
          type: "string",
          description:
            "For the photographer, one or two sentences: why these photos, this format, and this time. Cite the data you used, and say when something is a general default rather than this page's data.",
        },
        confidence: {
          type: "string",
          enum: [...CONFIDENCE_LEVELS],
          description: "How sure you are this is a good post at this time. Capped at medium while there is no engagement data.",
        },
      },
      required: ["slot", "format", "photoIds", "topicId", "mood", "reasoning", "confidence"],
    },
  },
  {
    name: "remove_item",
    description: "Take an item out of the plan to change your mind. Its photos and slot become free again.",
    parameters: {
      type: "object",
      properties: { item: { type: "string", description: "The item id returned by add_item, e.g. item-2." } },
      required: ["item"],
    },
  },
  {
    name: "finish",
    description: "Submit the plan with a short summary for the photographer. The plan is checked; fix any problems it reports.",
    parameters: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "Two to four sentences on why the plan is shaped this way: what the history suggested, the theme and format choices, and any shortfall with its reason. Do not restate post counts or per-week numbers; the app shows those.",
        },
      },
      required: ["summary"],
    },
  },
];

function systemPrompt(session: Session): string {
  const { settings, page } = session;
  const formats = settings.formats.join(", ");
  return [
    `You are the content planner for the Instagram photography page @${page.handle}.`,
    "You decide what to post, when, and in which format, using ONLY the photographer's own photos and topics from your tools.",
    "You never publish anything; the photographer reviews and approves every item.",
    "",
    `Plan window: ${session.slots[0]?.day ?? settings.startDate} for ${settings.weeks} week(s), time zone ${page.timezone}.`,
    `Target: ${session.feedTarget} feed posts (single, carousel, reel) at about ${settings.postsPerWeek} per week, spread evenly with at most one feed post per day.`,
    settings.formats.includes("story")
      ? `Stories are optional extras, at most ${session.storyLimit} in total. Good for casual frames or photos that don't stand alone.`
      : "Do not plan stories.",
    `Allowed formats: ${formats}.`,
    settings.note ? `Request from the photographer: ${settings.note}` : "",
    "",
    "How to choose:",
    "- Single: one photo strong enough to stand alone.",
    "- Carousel: 2-10 photos that belong together (same theme, a sequence, matching light). Carousels tend to earn saves.",
    "- Reel: a slideshow of 3-10 photos with motion or a clear progression; only when there are enough related photos.",
    `- At most ${settings.postsPerWeek} feed posts in each 7-day week of the plan, never on back-to-back days while the week has room (slots with nextToFeedPost true are refused then).`,
    "- Every photo in an item must have the topic's theme.",
    "- Vary themes and moods across consecutive posts. Match each photo's mood to the topic.",
    "- Don't spend all strong photos in the first week; keep the schedule sustainable.",
    "- If there are not enough photos for the target, plan fewer and say so in the summary.",
    ...(session.profile.performance
      ? [
          "- The page profile includes the account's Instagram history: recent posts (avoid repeating what was just posted), cadence, and likes + comments by format, weekday, and time of day.",
          "- Each posting slot carries a history line for its time of day and weekday. Between free slots, prefer the one whose history is stronger, and say which numbers you used (e.g. \"evening: median 12 vs afternoon 7\"). Never claim a slot's time is something it is not.",
          "- The format medians are a hint for choosing between formats when the photos allow more than one.",
          `- Groups with enoughData false (fewer than ${session.profile.performance.minGroupSize} posts) are too small to compare. There is no reach or saves data, so differences are hints, not proof.`,
        ]
      : ["- Be honest in reasoning: without engagement data, timing comes from general posting windows."]),
    "",
    "Process: call get_page_profile, list_posting_slots, list_topics, and list_photos; then add_item for each post; then finish.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function clip(text: string, max = 180): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

function usedPhotoIds(session: Session): Set<string> {
  return new Set(session.items.flatMap((item) => item.photoIds));
}

function feedDays(session: Session, exceptRef?: string): Set<string> {
  const days = new Set<string>();
  for (const item of session.approved) {
    if (FEED_FORMATS.includes(item.format)) days.add(localDay(new Date(item.scheduledAt), session.page.timezone));
  }
  for (const item of session.items) {
    if (item.ref !== exceptRef && FEED_FORMATS.includes(item.format)) days.add(item.slot.day);
  }
  return days;
}

function takenSlotIds(session: Session): Set<string> {
  return new Set(session.items.map((item) => item.slot.id));
}

/**
 * Free slots in the same plan week whose day has no feed post and no feed post on either side.
 * Empty when slot's day is not next to a feed post, or when no better day exists.
 */
function spacedAlternatives(session: Session, slot: Slot): string[] {
  const busy = feedDays(session);
  const isolated = (day: string) => !busy.has(day) && !busy.has(addDays(day, -1)) && !busy.has(addDays(day, 1));
  if (isolated(slot.day)) return [];
  const week = weekOf(session, slot.day);
  const taken = takenSlotIds(session);
  const approvedAt = new Set(session.approved.map((item) => item.scheduledAt));
  const days = new Set(
    session.slots
      .filter((other) => weekOf(session, other.day) === week && !taken.has(other.id) && !approvedAt.has(other.at) && isolated(other.day))
      .map((other) => other.day),
  );
  return [...days];
}

/** 0 for the first 7 days of the plan, 1 for the next 7, and so on. */
function weekOf(session: Session, day: string): number {
  const start = Date.parse(`${session.settings.startDate}T00:00:00Z`);
  return Math.floor((Date.parse(`${day}T00:00:00Z`) - start) / (7 * 86_400_000));
}

function feedInWeek(session: Session, week: number): number {
  return session.items.filter(
    (item) => FEED_FORMATS.includes(item.format) && weekOf(session, item.slot.day) === week,
  ).length;
}

function countFeed(session: Session): number {
  return session.items.filter((item) => FEED_FORMATS.includes(item.format)).length;
}

function photoView(photo: ImageRecord) {
  return {
    id: photo.id,
    description: photo.description,
    themes: photo.themes,
    moods: photo.moods,
    subjects: photo.subjects,
  };
}

// ---- tool handlers: each returns text for the model ----

function listSlots(session: Session): string {
  const taken = takenSlotIds(session);
  const busy = feedDays(session);
  const approvedAt = new Set(session.approved.map((item) => item.scheduledAt));
  const free = session.slots.filter((slot) => !taken.has(slot.id) && !approvedAt.has(slot.at));
  if (free.length === 0) return "No free slots are left in the plan window.";
  return JSON.stringify(
    free.map((slot) => ({
      id: slot.id,
      label: slot.label,
      dayHasFeedPost: busy.has(slot.day),
      nextToFeedPost: busy.has(addDays(slot.day, -1)) || busy.has(addDays(slot.day, 1)),
      ...slotHistory(session, slot),
    })),
  );
}

/** What the account's own history says about this slot's time of day and weekday, when there is enough of it. */
function slotHistory(session: Session, slot: Slot): { history?: string } {
  const engagement = session.profile.performance;
  if (!engagement) return {};
  const describe = (label: string, group: ReviewGroup | undefined) =>
    group
      ? `${label}: median ${group.medianEngagement} likes+comments over ${group.posts} posts${group.enoughData ? "" : " (too few to compare)"}`
      : `${label}: no posts`;
  const time = timeOfDay(slot.id.slice(11));
  const weekday = WEEKDAYS[new Date(`${slot.day}T00:00:00Z`).getUTCDay()]!;
  return {
    history: [
      describe(time, engagement.byTimeOfDay.find((group) => group.name === time)),
      describe(weekday, engagement.byWeekday.find((group) => group.name === weekday)),
      `account median ${engagement.median}`,
    ].join("; "),
  };
}

function listPhotos(session: Session, args: Record<string, unknown>): string {
  const used = usedPhotoIds(session);
  const theme = typeof args.theme === "string" ? args.theme : "";
  const mood = typeof args.mood === "string" ? args.mood : "";
  const photos = session.photos.filter(
    (photo) =>
      !used.has(photo.id) &&
      (!theme || photo.themes.includes(theme)) &&
      (!mood || photo.moods.includes(mood as Mood)),
  );
  if (photos.length === 0) {
    return used.size > 0 && !theme && !mood
      ? "Every available photo is already in this plan."
      : "No unused photos match that filter.";
  }
  return JSON.stringify({ count: photos.length, photos: photos.map(photoView) });
}

function addItem(session: Session, args: Record<string, unknown>): string {
  const problems: string[] = [];
  const format = typeof args.format === "string" ? (args.format as PlanFormat) : null;
  if (!format || !PLAN_FORMATS.includes(format)) problems.push(`format must be one of ${PLAN_FORMATS.join(", ")}.`);
  else if (!session.settings.formats.includes(format)) problems.push(`The photographer did not allow ${format} in this plan.`);

  const slot = session.slots.find((item) => item.id === args.slot);
  if (!slot) problems.push("slot must be an id from list_posting_slots.");
  else if (takenSlotIds(session).has(slot.id) || session.approved.some((item) => item.scheduledAt === slot.at)) {
    problems.push(`Slot ${slot.id} is already taken.`);
  } else if (format && FEED_FORMATS.includes(format) && feedDays(session).has(slot.day)) {
    problems.push(`${slot.day} already has a feed post. Pick another day.`);
  } else if (
    format &&
    FEED_FORMATS.includes(format) &&
    feedInWeek(session, weekOf(session, slot.day)) >= session.settings.postsPerWeek
  ) {
    problems.push(
      `Week ${weekOf(session, slot.day) + 1} already has ${session.settings.postsPerWeek} feed posts. Use a slot in another week so the plan stays evenly spread.`,
    );
  } else if (format && FEED_FORMATS.includes(format)) {
    const spread = spacedAlternatives(session, slot);
    if (spread.length > 0) {
      problems.push(
        `${slot.day} is the day before or after another feed post, and week ${weekOf(session, slot.day) + 1} still has free days that are not: ${spread.join(", ")}. Use one of those.`,
      );
    }
  }

  const photoIds = Array.isArray(args.photoIds)
    ? args.photoIds.filter((id): id is string => typeof id === "string")
    : [];
  if (format && PLAN_FORMATS.includes(format)) {
    const limits = FORMAT_PHOTO_LIMITS[format];
    if (photoIds.length < limits.min || photoIds.length > limits.max) {
      problems.push(`A ${format} takes ${limits.min === limits.max ? limits.min : `${limits.min} to ${limits.max}`} photo(s); got ${photoIds.length}.`);
    }
  }
  if (new Set(photoIds).size !== photoIds.length) problems.push("A photo appears twice.");
  const used = usedPhotoIds(session);
  const photos: ImageRecord[] = [];
  for (const id of photoIds) {
    const photo = session.photos.find((item) => item.id === id);
    if (!photo) problems.push(`${id} is not an available photo (use ids from list_photos).`);
    else if (used.has(id)) problems.push(`${id} is already used in this plan.`);
    else photos.push(photo);
  }

  const topic = session.topics.find((item) => item.id === args.topicId);
  if (!topic) problems.push("topicId must be an id from list_topics.");
  else {
    const offTheme = photos.filter((photo) => !photo.themes.includes(topic.theme)).map((photo) => photo.id);
    if (offTheme.length > 0) {
      problems.push(
        `${offTheme.join(", ")} ${offTheme.length === 1 ? "does" : "do"} not have the topic's theme "${topic.theme}". Every photo in an item must fit its topic.`,
      );
    }
  }

  const mood = typeof args.mood === "string" && (MOODS as readonly string[]).includes(args.mood) ? (args.mood as Mood) : null;
  if (!mood) problems.push(`mood must be one of ${MOODS.join(", ")}.`);
  const confidence =
    typeof args.confidence === "string" && (CONFIDENCE_LEVELS as readonly string[]).includes(args.confidence)
      ? (args.confidence as Confidence)
      : null;
  if (!confidence) problems.push("confidence must be low, medium, or high.");
  const reasoning = typeof args.reasoning === "string" ? args.reasoning.trim() : "";
  if (reasoning.length < MIN_REASONING) problems.push("reasoning must explain the choice in a sentence or two.");

  if (format && FEED_FORMATS.includes(format) && countFeed(session) >= session.feedTarget) {
    problems.push(`The plan already has ${session.feedTarget} feed posts, the target. Remove one first or finish.`);
  }
  if (format === "story" && session.items.filter((item) => item.format === "story").length >= session.storyLimit) {
    problems.push(`The plan already has the maximum of ${session.storyLimit} stories.`);
  }

  if (problems.length > 0 || !slot || !format || !topic || !mood || !confidence) {
    // Small models retry used photos in a loop; name what is left so they don't have to call list_photos again.
    const photoProblem = photoIds.some((id) => used.has(id) || !session.photos.some((photo) => photo.id === id));
    const left = session.photos.filter((photo) => !used.has(photo.id));
    const hint = photoProblem
      ? left.length
        ? ` Unused photos left: ${left.map((photo) => `${photo.id} (${photo.themes.join("/")})`).join(", ")}.`
        : " Every photo is used; call finish."
      : "";
    return `Not added. ${problems.join(" ")}${hint}`;
  }

  // Likes and comments alone (no reach or saves) never justify high confidence about timing or reach.
  const capped: Confidence = !session.profile.performance?.includesReachAndSaves && confidence === "high" ? "medium" : confidence;
  const ref = `item-${session.nextRef++}`;
  session.items.push({ ref, slot, format, photoIds, topic, mood, reasoning, confidence: capped });
  const feed = countFeed(session);
  const weeks = Array.from({ length: session.settings.weeks }, (_, week) => `week ${week + 1}: ${feedInWeek(session, week)}`);
  return `Added ${ref}: ${format} on ${slot.label}, ${photoIds.join(", ")}, topic ${topic.id}. Feed posts: ${feed} of ${session.feedTarget} (${weeks.join(", ")}; at most ${session.settings.postsPerWeek} per week).${
    feed >= session.feedTarget
      ? session.settings.formats.includes("story")
        ? " The feed target is reached: add stories if they help, then call finish with a summary."
        : " The feed target is reached: call finish now with a short summary."
      : ""
  }`;
}

function removeItem(session: Session, args: Record<string, unknown>): string {
  const index = session.items.findIndex((item) => item.ref === args.item);
  if (index === -1) return "No such item.";
  const [removed] = session.items.splice(index, 1);
  return `Removed ${removed!.ref}. Its photos and slot are free.`;
}

/** Hard problems block finishing; soft ones are reported once, then accepted. */
function finish(session: Session, args: Record<string, unknown>): string {
  const summary = typeof args.summary === "string" ? args.summary.trim() : "";
  if (!summary) return "Not finished: write a summary for the photographer.";
  if (session.items.length === 0) return "Not finished: the plan is empty. Add at least one item.";

  const soft: string[] = [];
  const feed = countFeed(session);
  if (feed < session.feedTarget) {
    const free = session.photos.filter((photo) => !usedPhotoIds(session).has(photo.id)).length;
    soft.push(
      `The plan has ${feed} of ${session.feedTarget} feed posts and ${free} photos are still unused. Add more, or keep it and say why in the summary.`,
    );
  }
  const feedItems = session.items
    .filter((item) => FEED_FORMATS.includes(item.format))
    .sort((a, b) => a.slot.at.localeCompare(b.slot.at));
  for (let i = 1; i < feedItems.length; i += 1) {
    if (feedItems[i]!.topic.theme === feedItems[i - 1]!.topic.theme) {
      soft.push(`${feedItems[i - 1]!.ref} and ${feedItems[i]!.ref} are back to back with the same theme "${feedItems[i]!.topic.theme}". Vary them if the photos allow.`);
      break;
    }
  }

  const usedDays = new Set(feedItems.map((item) => item.slot.day));
  const freeDays = new Set(session.slots.map((slot) => slot.day).filter((day) => !usedDays.has(day)));
  for (let i = 1; i < feedItems.length; i += 1) {
    const gap = (Date.parse(feedItems[i]!.slot.day) - Date.parse(feedItems[i - 1]!.slot.day)) / 86_400_000;
    if (gap === 1 && freeDays.size > 0) {
      soft.push(`${feedItems[i - 1]!.ref} and ${feedItems[i]!.ref} are on consecutive days while other days are free. Spread them out unless there is a reason.`);
      break;
    }
  }

  if (soft.length > 0 && !session.finishWarned) {
    session.finishWarned = true;
    return `Check before finishing: ${soft.join(" ")} Call finish again when you are done.`;
  }
  session.summary = summary;
  return "Plan accepted.";
}

function runTool(session: Session, call: ToolCall, profile: PageProfile, emit: Emit): string {
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(call.arguments || "{}") as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
  } catch {
    return "The arguments were not valid JSON. Call the tool again.";
  }

  const started = performance.now();
  const id = `tool-${call.id}`;
  const inputSummary = clip(Object.keys(args).length ? JSON.stringify(args) : "no arguments");
  emit({ type: "call", id, status: "in_progress", model: "local", purpose: `Tool: ${call.name}`, inputSummary });

  let result: string;
  switch (call.name) {
    case "get_page_profile":
      result = JSON.stringify({
        ...profile,
        planSettings: {
          feedTarget: session.feedTarget,
          storyLimit: session.storyLimit,
          formats: session.settings.formats,
          captionStyle: session.settings.style,
        },
      });
      break;
    case "list_posting_slots":
      result = listSlots(session);
      break;
    case "list_photos":
      result = listPhotos(session, args);
      break;
    case "list_topics":
      result = JSON.stringify(
        session.topics.map((topic) => ({ id: topic.id, title: topic.title, theme: topic.theme, idea: topic.idea, moods: topic.moods })),
      );
      break;
    case "add_item":
      result = addItem(session, args);
      break;
    case "remove_item":
      result = removeItem(session, args);
      break;
    case "finish":
      result = finish(session, args);
      break;
    default:
      result = `Unknown tool ${call.name}.`;
  }

  emit({
    type: "call",
    id,
    status: "completed",
    model: "local",
    purpose: `Tool: ${call.name}`,
    inputSummary,
    outputSummary: clip(result),
    durationMs: Math.round(performance.now() - started),
    usage: null,
  });
  if (["add_item", "remove_item", "finish"].includes(call.name)) {
    session.trace.push({ tool: call.name, summary: clip(result, 300) });
  }
  return result;
}

export async function runPlanner(
  input: PlannerInput,
  provider: AIProvider,
  emit: Emit,
): Promise<PlannerResult> {
  const slots = buildSlots({
    startDate: input.settings.startDate,
    days: input.settings.weeks * 7,
    timeZone: input.page.timezone,
    windows: input.page.postingWindows,
  });
  if (slots.length === 0) {
    throw new AgentError("There are no posting times left in that window. Choose a later start date.", 400);
  }

  const session: Session = {
    ...input,
    slots,
    feedTarget: Math.max(1, Math.round(input.settings.weeks * input.settings.postsPerWeek)),
    storyLimit: input.settings.formats.includes("story") ? input.settings.weeks * 2 : 0,
    items: [],
    nextRef: 1,
    finishWarned: false,
    summary: null,
    trace: [],
  };

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt(session) },
    { role: "user", content: "Plan my posts for this window." },
  ];
  // PLANNER_MODEL / PLANNER_BASE_URL / PLANNER_API_KEY are applied by the provider.
  let modelName = "";
  let nudges = 0;
  let failures = 0;

  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    let completion;
    try {
      completion = await trackModelCall(
        { purpose: "Planner: decide next step", inputSummary: `Turn ${turn + 1}, ${session.items.length} item(s) planned.`, emit },
        () => provider.chatWithTools({ messages, tools: TOOLS }),
      );
    } catch (error) {
      // A missing key will not fix itself; a flaky turn usually does.
      if (!(error instanceof AIProviderError) || error.kind === "missing_key") throw error;
      failures += 1;
      if (failures >= 3) break;
      continue;
    }
    failures = 0;
    modelName = completion.model;
    const calls = completion.toolCalls ?? [];

    if (calls.length === 0) {
      if (nudges >= 2) break;
      nudges += 1;
      if (completion.content) messages.push({ role: "assistant", content: completion.content });
      messages.push({
        role: "user",
        content: session.finishWarned
          ? "Fix what the check reported with add_item or remove_item, or call finish again with a summary that explains why you kept it."
          : "Use the tools to build the plan, then call finish.",
      });
      continue;
    }

    messages.push({
      role: "assistant",
      content: completion.content,
      tool_calls: calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })),
    });
    for (const call of calls) {
      messages.push({ role: "tool", tool_call_id: call.id, content: runTool(session, call, input.profile, emit) });
    }
    if (session.summary !== null) {
      return { items: session.items, summary: session.summary, trace: session.trace, model: modelName };
    }
  }

  // Out of turns or the model stopped answering: keep what was planned rather than throwing the work away.
  if (session.items.length > 0) {
    session.trace.push({ tool: "stop", summary: "Stopped before finishing; keeping the items planned so far." });
    return {
      items: session.items,
      summary: "The planner stopped before writing its summary. These are the posts it placed; review them as usual.",
      trace: session.trace,
      model: modelName,
    };
  }
  throw new AgentError("The planner could not build a plan. Please try again.", 502);
}
