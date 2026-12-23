import {
  AIProviderError,
  trackModelCall,
  type AIProvider,
  type ChatMessage,
  type ContentPart,
  type ToolCall,
  type ToolSpec,
} from "@/lib/ai/provider";
import type { PageProfile } from "@/lib/planner/pageProfile";
import { timeOfDay, WEEKDAYS } from "@/lib/instagram/review";
import { photoDataUrl } from "@/lib/library/thumbnails";
import { CRITIC_PASS_SCORE, reviewPlan, type PlanReview } from "@/lib/planner/critic";
import { addDays, buildSlots, localDay, type Slot } from "@/lib/planner/schedule";
import { newTopicId } from "@/lib/planner/topics";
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
  /** Topics the planner created with propose_topic; saved as drafts with the plan. */
  proposedTopics: Topic[];
  /** The critic's last review; null when it could not run. */
  review?: PlanReview | null;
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
  /** Topic ids already used by files or earlier proposals, so a new topic gets a fresh id. */
  takenTopicIds?: Set<string>;
  /** content/library/preferences.md: the photographer's rules plus what was learned from feedback. */
  preferences?: string;
  /** Recent feedback, one line each, newest first, for get_feedback. */
  recentFeedback?: string[];
  /** Revising a plan: the photographer's instruction and the plan's proposed items, already placed. */
  revision?: { instruction: string; items: PlannedItem[]; dropped: string[] };
}

/** At most this many new topics per plan: the note usually needs one. */
const MAX_PROPOSED_TOPICS = 3;

/** Photos per view_photos call, and in a whole plan run: enough to compare a few series. */
const MAX_VIEW_PHOTOS = 6;
const MAX_VIEWED_PER_PLAN = 36;

interface Session extends PlannerInput {
  slots: Slot[];
  feedTarget: number;
  storyLimit: number;
  items: PlannedItem[];
  nextRef: number;
  /** Check messages already sent back from finish. */
  warned: Set<string>;
  summary: string | null;
  trace: PlanTraceStep[];
  proposedTopics: Topic[];
  /** Photo ids view_photos asked for; the loop sends them as images after the tool results. */
  viewRequest: string[] | null;
  viewedCount: number;
  /** Set when the model refused an image; view_photos then says to use the descriptions. */
  imagesUnsupported: boolean;
  /** The critic reviews a finished plan once; a low score sends its notes back to the planner. */
  review: PlanReview | null;
  reviewed: boolean;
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
      "Unused photos not yet placed in this plan: description, tags, strength (1-10), themes, moods, series, and when taken. The same list is in the briefing; call this to refresh it or to filter.",
    parameters: {
      type: "object",
      properties: {
        theme: { type: "string", description: "Only photos with this theme." },
        mood: { type: "string", enum: [...MOODS], description: "Only photos that carry this mood." },
        tag: { type: "string", description: "Only photos with a tag containing this word, e.g. flower." },
        series: { type: "string", description: "Only photos in this series." },
      },
      required: [],
    },
  },
  {
    name: "list_topics",
    description: "The photographer's caption topics (and any you proposed): id, title, theme, idea, the moods each suits, and facts about the subject.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "propose_topic",
    description:
      "Create a caption topic when the photos or the photographer's note are about something no topic covers (e.g. a flower that grows outside the house). It is saved as a draft the photographer can keep. Then use its id in add_item.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short title, e.g. \"Harsinghar by the door\"." },
        idea: { type: "string", description: "One or two sentences: what posts on this topic show and say. Only facts from the note and the photos." },
        theme: { type: "string", description: "A page theme if one fits, else a short new lowercase-hyphenated label." },
        moods: { type: "array", items: { type: "string", enum: [...MOODS] } },
        hooks: { type: "array", items: { type: "string" }, description: "Up to 3 short lines in the page's voice, for inspiration." },
        avoid: { type: "array", items: { type: "string" }, description: "Things captions on this topic must not claim." },
        reason: { type: "string", description: "Why this topic is needed, for the photographer." },
      },
      required: ["title", "idea", "moods", "reason"],
    },
  },
  {
    name: "add_item",
    description:
      "Put one post in the plan. Photo counts: single 1, carousel 2-10, story 1-3, reel 3-10 (a photo slideshow). The photos must show what the topic is about. Do not write captions; they are written afterwards with the photos in view.",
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
    name: "view_photos",
    description:
      "Look at up to 6 photos before deciding: which frame of a series is strongest, whether photos belong together, or the order of a carousel or reel. The photos arrive in the next message, each labelled with its id. Use it for real choices, not to look at every photo.",
    parameters: {
      type: "object",
      properties: {
        photoIds: { type: "array", items: { type: "string" }, description: "Up to 6 photo ids from the briefing or list_photos." },
      },
      required: ["photoIds"],
    },
  },
  {
    name: "get_feedback",
    description:
      "What the photographer did with recent plan items: rejections with their reason, caption and time edits, regenerate notes, approvals. The PREFERENCES in the briefing summarise it; use this for detail.",
    parameters: { type: "object", properties: {}, required: [] },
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
    "- Single: one photo strong enough to stand alone; prefer strength 7 or more.",
    "- Carousel: 2-10 photos that belong together, usually from one series (taken minutes apart: same subject and light). Order them as a sequence. Carousels tend to earn saves.",
    "- Reel: a slideshow of 3-10 photos with motion or a clear progression; only when there are enough related photos.",
    "- A series is one moment. Do not spend its near-identical frames as separate singles; use its best frame as a single, or its best 3-6 frames as one carousel or reel, and leave the rest for later plans.",
    `- At most ${settings.postsPerWeek} feed posts in each 7-day week of the plan, never on back-to-back days while the week has room (slots next to a feed post are refused then).`,
    "- Match photos to topics by what they actually show (description and tags). Themes come from automatic tagging and can be wrong.",
    `- Look before you choose: call view_photos (up to ${MAX_VIEW_PHOTOS} ids) to compare the frames of a series, pick a single's best frame, or check that a carousel's photos belong together and set their order. You have ${MAX_VIEWED_PER_PLAN} views in this plan; spend them on real choices.`,
    "- If the photographer's note, or a group of photos, is about something no topic covers, call propose_topic first and use the new topic.",
    "- Vary topics and moods across consecutive posts. Match each photo's mood to the topic.",
    "- Follow the PREFERENCES in the briefing when there are any: they come from the photographer and from what they rejected or edited before.",
    "- Don't spend all strong photos in the first week; keep the schedule sustainable.",
    "- If there are not enough photos for the target, plan fewer and say so in the summary.",
    ...(session.profile.performance
      ? [
          "- The page profile includes the account's Instagram history: recent posts (avoid repeating what was just posted), cadence, and likes + comments by format, weekday, and time of day.",
          "- The profile's performance has medians by time of day and by weekday (list_posting_slots shows them per slot). Between free slots, prefer the stronger one, and say which numbers you used (e.g. \"evening: median 12 vs afternoon 7\"). Never claim a slot's time is something it is not.",
          "- The format medians are a hint for choosing between formats when the photos allow more than one.",
          `- Groups with enoughData false (fewer than ${session.profile.performance.minGroupSize} posts) are too small to compare. There is no reach or saves data, so differences are hints, not proof.`,
        ]
      : ["- Be honest in reasoning: without engagement data, timing comes from general posting windows."]),
    "",
    "Process: the briefing in the first message has the profile, slots, topics, and photos. Propose a topic if needed, then add_item for each post, then finish. Call the list tools only to refresh or filter.",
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
    tags: photo.tags,
    strength: photo.strength,
    themes: photo.themes,
    moods: photo.moods,
    series: photo.seriesId,
    taken: photo.capturedAt?.slice(0, 16).replace("T", " ") ?? null,
  };
}

/** One line per photo for the briefing: id, strength, tags, themes, moods, and the description. */
function photoLine(photo: ImageRecord): string {
  return [
    `  ${photo.id}`,
    photo.strength !== null ? `strength ${photo.strength}` : "",
    photo.tags.length ? `tags: ${photo.tags.join(", ")}` : "",
    `themes: ${photo.themes.join(", ") || "none"}`,
    `moods: ${photo.moods.join(", ") || "none"}`,
    `"${photo.description}"`,
  ]
    .filter(Boolean)
    .join(" | ");
}

/**
 * Everything the planner needs, in the first message, so it does not spend turns on reads.
 * Photos are grouped by series; slots are listed compactly (their engagement is in the profile).
 */
function briefing(session: Session): string {
  const profile = {
    ...session.profile,
    planSettings: {
      feedTarget: session.feedTarget,
      storyLimit: session.storyLimit,
      formats: session.settings.formats,
      captionStyle: session.settings.style,
    },
  };

  const byDay = new Map<string, string[]>();
  for (const slot of session.slots) byDay.set(slot.day, [...(byDay.get(slot.day) ?? []), slot.id.slice(11)]);
  const taken = new Set(session.approved.map((item) => localDay(new Date(item.scheduledAt), session.page.timezone)));
  const slotLines = [...byDay.entries()].map(
    ([day, times]) =>
      `  ${day} ${WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()]!.slice(0, 3)}: ${times.map((time) => `${time} (${timeOfDay(time)})`).join(", ")}${taken.has(day) ? " - already has an approved post" : ""}`,
  );

  const topicLines = session.topics.map(
    (topic) =>
      `  ${topic.id} (${[topic.theme ? `theme ${topic.theme}` : "", topic.moods.length ? `moods ${topic.moods.join(", ")}` : "", topic.source === "document" ? "from topics.md" : ""].filter(Boolean).join("; ") || "no theme"}): ${topic.title}. ${topic.idea}${topic.facts?.length ? ` Facts: ${topic.facts.join("; ")}.` : ""}`,
  );

  const series = new Map<string, ImageRecord[]>();
  const singles: ImageRecord[] = [];
  const inPlan = usedPhotoIds(session);
  for (const photo of [...session.photos].filter((entry) => !inPlan.has(entry.id)).sort((a, b) => (a.capturedAt ?? "~").localeCompare(b.capturedAt ?? "~") || a.id.localeCompare(b.id))) {
    if (photo.seriesId) series.set(photo.seriesId, [...(series.get(photo.seriesId) ?? []), photo]);
    else singles.push(photo);
  }
  const when = (photo: ImageRecord) => photo.capturedAt?.slice(0, 16).replace("T", " ") ?? "unknown time";
  const photoBlocks = [
    ...[...series.entries()].map(([id, photos]) =>
      [`Series ${id}: ${photos.length} photos taken ${when(photos[0]!)} to ${when(photos.at(-1)!).slice(11)}`, ...photos.map(photoLine)].join("\n"),
    ),
    singles.length ? ["Photos on their own:", ...singles.map((photo) => `${photoLine(photo)} | taken ${when(photo)}`)].join("\n") : "",
  ].filter(Boolean);

  const revision = session.revision;
  const currentLines = revision
    ? revision.items.map(
        (item) => `  ${item.ref}: ${item.slot.label} (slot ${item.slot.id}), ${item.format}, topic ${item.topic.id}, mood ${item.mood}, photos ${item.photoIds.join(", ")}`,
      )
    : [];
  return [
    revision
      ? `Revise my current plan. I ask: "${revision.instruction}". Change only what this needs and keep the other items as they are: their captions are kept too. Use remove_item and add_item, then finish, and say in the summary what you changed.`
      : "Plan my posts for this window. Everything you need is below.",
    ...(revision
      ? [
          "",
          "CURRENT PLAN (already placed; remove_item frees an item's photos and slot)",
          ...currentLines,
          ...(revision.dropped.length ? [`Dropped before you start, because a photo was deleted: ${revision.dropped.join("; ")}.`] : []),
        ]
      : []),
    "",
    "PAGE PROFILE",
    JSON.stringify(profile),
    "",
    `POSTING SLOTS (slot id = date + "T" + time, e.g. ${session.slots[0]?.id ?? "2026-01-05T19:00"}; times in ${session.page.timezone})`,
    ...slotLines,
    "",
    ...(session.preferences
      ? ["PREFERENCES (the photographer's rules and what their feedback taught; follow them)", session.preferences, ""]
      : []),
    "TOPICS",
    ...topicLines,
    "",
    `PHOTOS (${session.photos.length - inPlan.size} unused; photos in one series were taken minutes apart)`,
    ...photoBlocks,
  ].join("\n");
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

/** Queue photos for the model to look at; the loop sends them as images after the tool results. */
function viewPhotos(session: Session, args: Record<string, unknown>): string {
  if (session.imagesUnsupported) return "This model cannot be shown images here. Decide from the descriptions, tags and strength.";
  const asked = Array.isArray(args.photoIds) ? [...new Set(args.photoIds.filter((id): id is string => typeof id === "string"))] : [];
  const known = new Set(session.photos.map((photo) => photo.id));
  const unknown = asked.filter((id) => !known.has(id));
  const ids = asked.filter((id) => known.has(id)).slice(0, MAX_VIEW_PHOTOS);
  const left = MAX_VIEWED_PER_PLAN - session.viewedCount;
  if (left <= 0) return `You have looked at ${MAX_VIEWED_PER_PLAN} photos in this plan, the limit. Decide from what you have seen and the descriptions.`;
  const shown = ids.slice(0, left);
  if (shown.length === 0) return `No photos to show. photoIds must be ids of available photos${unknown.length ? `; unknown: ${unknown.join(", ")}` : ""}.`;
  session.viewRequest = shown;
  session.viewedCount += shown.length;
  return [
    `Showing ${shown.join(", ")} in the next message.`,
    asked.length > shown.length ? `Not shown: ${asked.filter((id) => !shown.includes(id)).join(", ")} (unknown, or over the limit of ${MAX_VIEW_PHOTOS} per call).` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The message that shows the requested photos; older ones are reduced to text to keep requests small. */
async function photoMessage(session: Session, messages: ChatMessage[]): Promise<ChatMessage | null> {
  const ids = session.viewRequest ?? [];
  session.viewRequest = null;
  for (const message of messages) {
    if (message.role === "user" && Array.isArray(message.content)) {
      const shownIds = message.content.flatMap((part) => (part.type === "text" && part.text.startsWith("Photo ") ? [part.text.slice(6, -1)] : []));
      message.content = `[Photos you looked at earlier: ${shownIds.join(", ")}. Not shown again.]`;
    }
  }
  const parts: ContentPart[] = [{ type: "text", text: "The photos you asked to look at:" }];
  const missing: string[] = [];
  for (const id of ids) {
    const photo = session.photos.find((entry) => entry.id === id)!;
    const url = await photoDataUrl(photo);
    if (!url) {
      missing.push(id);
      continue;
    }
    parts.push({ type: "text", text: `Photo ${id}:` }, { type: "image_url", image_url: { url } });
  }
  if (parts.length === 1) return { role: "user", content: `The photos could not be loaded (${missing.join(", ")}). Decide from the descriptions.` };
  if (missing.length) parts.push({ type: "text", text: `Could not be loaded: ${missing.join(", ")}.` });
  return { role: "user", content: parts };
}

/** Replace every image in the conversation with text, after the model refused one. */
function dropImages(messages: ChatMessage[]): boolean {
  let dropped = false;
  for (const message of messages) {
    if (message.role === "user" && Array.isArray(message.content)) {
      message.content = "[Photos could not be shown to this model. Decide from the descriptions, tags and strength.]";
      dropped = true;
    }
  }
  return dropped;
}

function listPhotos(session: Session, args: Record<string, unknown>): string {
  const used = usedPhotoIds(session);
  const theme = typeof args.theme === "string" ? args.theme : "";
  const mood = typeof args.mood === "string" ? args.mood : "";
  const tag = typeof args.tag === "string" ? args.tag.toLowerCase() : "";
  const series = typeof args.series === "string" ? args.series : "";
  const photos = session.photos.filter(
    (photo) =>
      !used.has(photo.id) &&
      (!theme || photo.themes.includes(theme)) &&
      (!mood || photo.moods.includes(mood as Mood)) &&
      (!tag || photo.tags.some((entry) => entry.includes(tag))) &&
      (!series || photo.seriesId === series),
  );
  if (photos.length === 0) {
    return used.size > 0 && !theme && !mood && !tag && !series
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
  if (!topic) problems.push("topicId must be an id from the topic list (or one you created with propose_topic).");
  // Themes come from automatic tagging and can be wrong, so a mismatch is a note, not a refusal.
  const offTheme =
    topic && topic.source !== "agent" && topic.theme
      ? photos.filter((photo) => !photo.themes.includes(topic.theme)).map((photo) => photo.id)
      : [];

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
  const themeNote = offTheme.length
    ? ` Note: ${offTheme.join(", ")} ${offTheme.length === 1 ? "is" : "are"} not tagged "${topic.theme}"; keep it only if the photos really show the topic.`
    : "";
  return `Added ${ref}: ${format} on ${slot.label}, ${photoIds.join(", ")}, topic ${topic.id}.${themeNote} Feed posts: ${feed} of ${session.feedTarget} (${weeks.join(", ")}; at most ${session.settings.postsPerWeek} per week).${
    feed >= session.feedTarget
      ? session.settings.formats.includes("story")
        ? " The feed target is reached: add stories if they help, then call finish with a summary."
        : " The feed target is reached: call finish now with a short summary."
      : ""
  }`;
}

function stringArray(value: unknown, max: number): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean).slice(0, max)
    : [];
}

function proposeTopic(session: Session, args: Record<string, unknown>): string {
  const problems: string[] = [];
  const title = typeof args.title === "string" ? args.title.trim() : "";
  const idea = typeof args.idea === "string" ? args.idea.trim() : "";
  const reason = typeof args.reason === "string" ? args.reason.trim() : "";
  if (title.length < 3 || title.length > 60) problems.push("title must be 3 to 60 characters.");
  if (idea.length < 10 || idea.length > 400) problems.push("idea must be one or two sentences.");
  if (!reason) problems.push("reason must say why the topic is needed.");
  const moods = stringArray(args.moods, 3).filter((mood): mood is Mood => (MOODS as readonly string[]).includes(mood));
  if (moods.length === 0) problems.push(`moods must include at least one of ${MOODS.join(", ")}.`);
  if (session.proposedTopics.length >= MAX_PROPOSED_TOPICS) problems.push(`At most ${MAX_PROPOSED_TOPICS} new topics per plan.`);
  const duplicate = session.topics.find((topic) => topic.title.toLowerCase() === title.toLowerCase());
  if (duplicate) problems.push(`Topic ${duplicate.id} already has that title; use it.`);
  if (problems.length > 0) return `Not created. ${problems.join(" ")}`;

  const rawTheme = typeof args.theme === "string" ? args.theme.trim().toLowerCase() : "";
  const theme = session.page.themes.includes(rawTheme)
    ? rawTheme
    : rawTheme.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "note";
  const taken = new Set([...(session.takenTopicIds ?? []), ...session.topics.map((topic) => topic.id)]);
  const topic: Topic = {
    id: newTopicId(title, taken),
    title,
    theme,
    idea,
    moods,
    hooks: stringArray(args.hooks, 3),
    avoid: stringArray(args.avoid, 5),
    source: "agent",
    status: "draft",
    reason,
  };
  session.topics.push(topic);
  session.proposedTopics.push(topic);
  return `Created topic ${topic.id} (theme ${theme}). It is a draft the photographer can keep. Use topicId "${topic.id}" in add_item.`;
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
    // A topic without a theme counts as its own theme.
    const [before, after] = [feedItems[i - 1]!.topic, feedItems[i]!.topic];
    if ((before.theme || before.id) === (after.theme || after.id)) {
      soft.push(`${feedItems[i - 1]!.ref} and ${feedItems[i]!.ref} are back to back with the same ${after.theme ? `theme "${after.theme}"` : `topic "${after.title}"`}. Vary them if the photos allow.`);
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

  // Each problem is reported once; a fix that causes a new one (a removed item that was not
  // replaced, say) is reported too, so the plan is not accepted short without a word.
  const fresh = soft.filter((line) => !session.warned.has(line));
  if (fresh.length > 0) {
    for (const line of fresh) session.warned.add(line);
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
    case "view_photos":
      result = viewPhotos(session, args);
      break;
    case "get_feedback":
      result = session.recentFeedback?.length ? session.recentFeedback.join("\n") : "No feedback yet: no plan item has been approved, rejected or edited.";
      break;
    case "list_topics":
      result = JSON.stringify(
        session.topics.map((topic) => ({ id: topic.id, title: topic.title, theme: topic.theme, idea: topic.idea, moods: topic.moods, facts: topic.facts ?? [] })),
      );
      break;
    case "propose_topic":
      result = proposeTopic(session, args);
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
  if (["propose_topic", "add_item", "remove_item", "finish"].includes(call.name)) {
    session.trace.push({ tool: call.name, summary: clip(result, 300) });
  }
  return result;
}

/**
 * Text a model wrote next to its tool calls, as kept in the conversation. Some self-hosted models
 * leak their reasoning channel here; it is dropped, and the rest is clipped, so it does not
 * grow every later turn.
 */
function assistantText(content: string): string {
  return clip(content.replace(/<\|channel>[\s\S]*?<channel\|>/g, " ").replace(/<\|?channel\|?>/g, " "), 600);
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
    // A revision starts from the current items; new ones get fresh refs.
    items: [...(input.revision?.items ?? [])],
    nextRef: (input.revision?.items.length ?? 0) + 1,
    warned: new Set(),
    summary: null,
    trace: [],
    // A copy: proposed topics are added to this session only.
    topics: [...input.topics],
    proposedTopics: [],
    viewRequest: null,
    viewedCount: 0,
    imagesUnsupported: false,
    review: null,
    reviewed: false,
  };

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt(session) },
    { role: "user", content: briefing(session) },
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
      // A model that cannot take images answers 400-class errors: continue without them.
      if (error instanceof AIProviderError && [400, 413, 415, 422].includes(error.status ?? 0) && dropImages(messages)) {
        session.imagesUnsupported = true;
        continue;
      }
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
        content: session.warned.size > 0
          ? "Fix what the check reported with add_item or remove_item, or call finish again with a summary that explains why you kept it."
          : "Use the tools to build the plan, then call finish.",
      });
      continue;
    }

    messages.push({
      role: "assistant",
      content: assistantText(completion.content),
      tool_calls: calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })),
    });
    for (const call of calls) {
      messages.push({ role: "tool", tool_call_id: call.id, content: runTool(session, call, input.profile, emit) });
    }
    if (session.viewRequest) {
      const shown = await photoMessage(session, messages);
      if (shown) messages.push(shown);
    }
    if (session.summary !== null && !session.reviewed && !session.revision) {
      // The rules passed; now a separate call judges the plan as a whole, once. Not for a
      // revision: there the photographer has said what to change, and a review of the whole
      // plan would change items they asked to keep.
      session.reviewed = true;
      const used = usedPhotoIds(session);
      session.review = await reviewPlan(
        provider,
        {
          page: session.page,
          preferences: session.preferences,
          items: session.items,
          photos: session.photos,
          unusedPhotos: session.photos.filter((photo) => !used.has(photo.id)).length,
        },
        emit,
      );
      const review = session.review;
      if (review) session.trace.push({ tool: "review", summary: `Critic score ${review.score}/10${review.notes.length ? `: ${review.notes.join(" ")}` : ""}` });
      if (review && review.score < CRITIC_PASS_SCORE && review.notes.length > 0) {
        session.summary = null;
        messages.push({
          role: "user",
          content: [
            `A reviewer scored this plan ${review.score}/10. Their notes:`,
            ...review.notes.map((note) => `- ${note}`),
            "Fix what you agree with using view_photos, remove_item and add_item, then call finish again. If you disagree with a note, call finish and say why in the summary.",
          ].join("\n"),
        });
        continue;
      }
    }
    if (session.summary !== null) {
      return {
        items: session.items,
        summary: session.summary,
        trace: session.trace,
        model: modelName,
        proposedTopics: session.proposedTopics.filter((topic) => session.items.some((item) => item.topic.id === topic.id)),
        review: session.review,
      };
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
      proposedTopics: session.proposedTopics.filter((topic) => session.items.some((item) => item.topic.id === topic.id)),
      review: session.review,
    };
  }
  throw new AgentError("The planner could not build a plan. Please try again.", 502);
}
