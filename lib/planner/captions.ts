import { existsSync, readFileSync } from "fs";
import sharp from "sharp";

import { AIProviderError, trackModelCall, type AIProvider } from "@/lib/ai/provider";
import { resolveImageFile } from "@/lib/library/content";
import { parseJsonObject } from "@/lib/validation";
import type { CallEvent, CaptionStyle, ImageRecord, InstagramPage, Mood, Topic } from "@/types/agent";
import type { ItemCopy, PlanFormat, SlideCopy } from "@/types/plan";

const BANNED_PHRASES = [
  "capture the essence",
  "embrace the beauty",
  "where dreams meet",
  "nature's masterpiece",
  "lost in the moment",
  "link in bio",
  "shop now",
  "buy now",
];

const STYLE_GUIDE: Record<CaptionStyle, string> = {
  Minimal: "Minimal: one or two short lines, at most 25 words. Let the photo speak.",
  Poetic: "Poetic: rhythm and one clear image; restrained, no stacked metaphors.",
  Emotional: "Emotional: an honest feeling the photo carries, said plainly.",
  Aesthetic: "Aesthetic: light, colour, texture; sensory and spare.",
  Personal: "Personal: first person, a small true-feeling moment from behind the camera. Do not invent events.",
  "Urdu-English":
    "Urdu-English: natural Roman Urdu mixed with English, the way people actually text. Do not force Urdu into every line.",
};

const FORMAT_GUIDE: Record<PlanFormat, string> = {
  single:
    "Single post: one caption for one photo. slides holds one entry whose text is alt text: a plain, literal description of what is visible, for people using screen readers. Not a caption, not a feeling.",
  carousel:
    "Carousel: the caption frames the set. Order slides as a sequence (opening frame, middle, closing frame). Each slide text is alt text: a plain, literal description of that photo for screen readers.",
  story:
    "Story: no feed caption (return an empty caption). Each slide text is the short overlay line for that frame, at most 12 words. Use 0 to 2 hashtags.",
  reel:
    "Reel (photo slideshow): a caption, a hook of at most 8 words shown on screen in the first second, and reelNotes describing order, roughly how long each photo stays, and the mood of the sound. Each slide text is optional on-screen text (may be empty).",
};

export interface CaptionRequest {
  page: InstagramPage;
  format: PlanFormat;
  topic: Topic;
  mood: Mood;
  style: CaptionStyle;
  photos: ImageRecord[];
  note?: string;
  /** Captions of other posts in the same plan: the new one must not repeat them. */
  otherCaptions?: string[];
  /** Captions the photographer wrote that did well, to match the page's voice. */
  voiceExamples?: string[];
}

/** At most this many photos are shown to the caption model; the rest are described in text. */
const MAX_CAPTION_IMAGES = 4;

/** Set when the caption model refused images once, so later items do not try again. */
let imagesUnsupported = false;

/** Small JPEG data URLs of the first photos, for the caption model to look at. Missing files are skipped. */
export async function photoDataUrls(photos: ImageRecord[]): Promise<string[]> {
  const urls: string[] = [];
  for (const photo of photos.slice(0, MAX_CAPTION_IMAGES)) {
    try {
      const file = resolveImageFile(photo);
      if (!existsSync(file)) continue;
      const bytes = await sharp(readFileSync(file)).resize(512, 512, { fit: "inside" }).jpeg({ quality: 80 }).toBuffer();
      urls.push(`data:image/jpeg;base64,${bytes.toString("base64")}`);
    } catch {
      // An unreadable file is described in text instead.
    }
  }
  return urls;
}

/** Drop banned tags, dedupe, always include the page's own tags, cap at 6. */
export function applyHashtagPolicy(tags: string[], page: InstagramPage): string[] {
  const banned = new Set(page.neverHashtags.map((tag) => tag.toLowerCase()));
  const kept: string[] = [];

  for (const tag of tags) {
    const normalized = tag.startsWith("#") ? tag : `#${tag.replace(/^#+/, "")}`;
    if (normalized.length < 2 || banned.has(normalized.toLowerCase())) continue;
    if (kept.some((existing) => existing.toLowerCase() === normalized.toLowerCase())) {
      continue;
    }
    kept.push(normalized);
  }

  for (const tag of page.alwaysHashtags) {
    const normalized = tag.startsWith("#") ? tag : `#${tag}`;
    if (kept.some((existing) => existing.toLowerCase() === normalized.toLowerCase())) {
      continue;
    }
    kept.push(normalized);
  }

  const required = page.alwaysHashtags.map((tag) => tag.toLowerCase());
  const pinned = kept.filter((tag) => required.includes(tag.toLowerCase()));
  const optional = kept.filter((tag) => !required.includes(tag.toLowerCase()));
  return [...optional.slice(0, Math.max(0, 6 - pinned.length)), ...pinned];
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function buildPrompt(request: CaptionRequest, previousIssues: string[], imageCount = 0): string {
  const { page, topic } = request;
  const shape = {
    caption: request.format === "story" ? "" : "string",
    hashtags: ["#tag"],
    slides: request.photos.map((photo) => ({ imageId: photo.id, text: "string" })),
    ...(request.format === "reel" ? { hook: "string", reelNotes: "string" } : {}),
  };
  return [
    `Write Instagram copy for @${page.handle}. Niche: ${page.niche}. Audience: ${page.audience}.`,
    `Voice: ${page.voice}. Language: ${page.language}. Caption length: ${page.captionLength}.`,
    STYLE_GUIDE[request.style],
    `Mood: ${request.mood}.`,
    `Topic: ${topic.title}. ${topic.idea}`,
    topic.hooks.length
      ? `Lines from the photographer for this topic, for inspiration. Do not copy them word for word: ${topic.hooks.join(" | ")}`
      : "",
    `Never: ${[...page.avoid, ...topic.avoid].join("; ")}.`,
    FORMAT_GUIDE[request.format],
    imageCount > 0
      ? `${imageCount === request.photos.length ? "The photos are" : `The first ${imageCount} photos are`} attached, in the order listed below. Look at them: write about what is actually in the frame. Never mention, or add an emoji for, anything that is not visible (no coffee cup unless there is one).`
      : "Use only details in the photo descriptions and the topic.",
    "Do not invent a place, person, brand, or event.",
    "No hashtags inside caption or slide text. At most 3 emojis. Avoid clichés such as: " +
      BANNED_PHRASES.slice(0, 5).map((phrase) => `"${phrase}"`).join(", ") + ".",
    request.format === "story" ? "" : "Return 3 to 6 hashtags, specific to the photo and topic.",
    request.note ? `Request from the photographer: ${request.note}` : "",
    request.voiceExamples?.length
      ? `Captions the photographer wrote that readers liked. Match their voice, length, and rhythm; never copy them:\n${request.voiceExamples.map((example) => `- ${example}`).join("\n")}`
      : "",
    "",
    "Photos:",
    JSON.stringify(
      request.photos.map((photo) => ({ imageId: photo.id, description: photo.description, subjects: photo.subjects })),
      null,
      2,
    ),
    "",
    // Last, where small models weigh it most: what this caption must not repeat.
    request.otherCaptions?.length
      ? `These captions are already used in this plan. Yours must open with different words and say something different:\n${request.otherCaptions.map((caption) => `- ${caption}`).join("\n")}`
      : "",
    previousIssues.length ? `Your last attempt had these problems; fix them: ${previousIssues.join(" ")}` : "",
    `Return JSON in exactly this shape: ${JSON.stringify(shape)}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function readCopy(raw: unknown, request: CaptionRequest): ItemCopy {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("invalid_copy");
  const record = raw as Record<string, unknown>;
  const caption = typeof record.caption === "string" ? record.caption.trim() : "";
  if (!caption && request.format !== "story") throw new Error("invalid_field:caption");

  const tags = (Array.isArray(record.hashtags) ? record.hashtags : [])
    .filter((tag): tag is string => typeof tag === "string")
    .map((tag) => tag.trim().replace(/^#*/, "#"))
    .filter((tag) => /^#[\p{L}\p{N}_]+$/u.test(tag));

  // Accept the photos in any order the model chose (it may sequence a carousel), but only these photos.
  const wanted = new Set(request.photos.map((photo) => photo.id));
  const slides: SlideCopy[] = [];
  for (const slide of Array.isArray(record.slides) ? record.slides : []) {
    if (typeof slide !== "object" || slide === null) continue;
    const { imageId, text } = slide as Record<string, unknown>;
    if (typeof imageId !== "string" || !wanted.has(imageId) || slides.some((s) => s.imageId === imageId)) continue;
    slides.push({ imageId, text: typeof text === "string" ? text.trim() : "" });
  }
  for (const photo of request.photos) {
    if (!slides.some((slide) => slide.imageId === photo.id)) slides.push({ imageId: photo.id, text: "" });
  }

  const copy: ItemCopy = {
    caption,
    hashtags:
      request.format === "story" ? tags.slice(0, 2) : applyHashtagPolicy(tags, request.page),
    slides,
    issues: [],
  };
  if (request.format === "reel") {
    copy.hook = typeof record.hook === "string" ? record.hook.trim() : "";
    copy.reelNotes = typeof record.reelNotes === "string" ? record.reelNotes.trim() : "";
  }
  return copy;
}

function openingOf(text: string): string {
  return (text.toLowerCase().split(/[.!?\n]/)[0] ?? "").replace(/[^\p{L}\p{N} ]/gu, "").trim();
}

export function checkCopy(copy: ItemCopy, request: CaptionRequest): string[] {
  const issues: string[] = [];
  const opening = openingOf(copy.caption);
  if (opening && request.otherCaptions?.some((other) => openingOf(other) === opening)) {
    issues.push("The caption opens the same way as another post in this plan.");
  }
  const hooks = request.topic.hooks.map((hook) => openingOf(hook));
  if (opening && hooks.includes(opening)) {
    issues.push("The caption copies a topic line word for word; make it this photo's own.");
  }
  const limit =
    request.style === "Minimal" ? 25 : request.page.captionLength === "short" ? 70 : 120;
  if (request.format !== "story" && wordCount(copy.caption) > limit) {
    issues.push(`The caption is over ${limit} words.`);
  }
  const texts = [copy.caption, copy.hook ?? "", ...copy.slides.map((slide) => slide.text)];
  if (texts.some((text) => /(?:^|\s)#[\p{L}\p{N}_]+/u.test(text))) {
    issues.push("Hashtags belong in the hashtag list, not in the text.");
  }
  if (texts.some((text) => BANNED_PHRASES.some((phrase) => text.toLowerCase().includes(phrase)))) {
    issues.push("The copy uses a cliché or a hard sell.");
  }
  if ((copy.caption.match(/\p{Extended_Pictographic}/gu) ?? []).length > 3) {
    issues.push("Too many emojis in the caption.");
  }
  if (request.format !== "story" && (copy.hashtags.length < 3 || copy.hashtags.length > 6)) {
    issues.push("Use 3 to 6 hashtags.");
  }
  if (request.format === "story" && copy.slides.some((slide) => wordCount(slide.text) > 12)) {
    issues.push("A story overlay line is over 12 words.");
  }
  if (request.format === "reel" && (!copy.hook || wordCount(copy.hook) > 8 || !copy.reelNotes)) {
    issues.push("A reel needs a hook of at most 8 words and slideshow notes.");
  }
  // Reel slide text is optional on-screen text, so only singles and carousels need it.
  if ((request.format === "single" || request.format === "carousel") && copy.slides.some((slide) => !slide.text)) {
    issues.push("Every photo needs alt text.");
  }
  return issues;
}

/** Write copy for one planned post: one model call, plus up to two revisions if the checks fail. */
export async function writeItemCopy(
  provider: AIProvider,
  request: CaptionRequest,
  emit: (event: CallEvent) => void,
): Promise<ItemCopy> {
  let best: ItemCopy | null = null;
  let issues: string[] = [];
  let images = imagesUnsupported ? [] : await photoDataUrls(request.photos);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const call = () =>
      trackModelCall(
        {
          purpose: attempt === 0 ? `Write ${request.format} copy` : `Revise ${request.format} copy`,
          inputSummary: `${request.topic.title}, ${request.mood}, ${request.style}, ${request.photos.map((p) => p.id).join(", ")}${images.length ? `, ${images.length} image(s) attached` : ""}`,
          emit,
        },
        () =>
          provider.generateText({
            prompt: buildPrompt(request, issues, images.length),
            json: true,
            images,
            job: "caption",
          }),
      );
    let completion;
    try {
      completion = await call();
    } catch (error) {
      // A model that does not take images answers 400-class errors: fall back to descriptions.
      const refusedImages =
        images.length > 0 && error instanceof AIProviderError && [400, 413, 415, 422].includes(error.status ?? 0);
      if (!refusedImages) throw error;
      imagesUnsupported = true;
      images = [];
      completion = await call();
    }
    let copy: ItemCopy;
    try {
      copy = readCopy(parseJsonObject(completion.content), request);
    } catch {
      issues = ["The last reply was not the JSON shape requested."];
      continue;
    }
    copy.issues = checkCopy(copy, request);
    if (!best || copy.issues.length <= best.issues.length) best = copy;
    if (copy.issues.length === 0) break;
    issues = copy.issues;
  }

  return best ?? emptyCopy(request.photos, "Copy could not be written. Use Regenerate copy to try again.");
}

/** Placeholder copy for an item whose copy could not be written; the issue tells the photographer why. */
export function emptyCopy(photos: Array<{ id: string }>, issue: string): ItemCopy {
  return {
    caption: "",
    hashtags: [],
    slides: photos.map((photo) => ({ imageId: photo.id, text: "" })),
    issues: [issue],
  };
}
