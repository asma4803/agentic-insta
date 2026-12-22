import type { AIProvider } from "@/lib/ai/provider";
import { parseJsonObject } from "@/lib/validation";
import { MOODS, type InstagramPage, type Mood } from "@/types/agent";

export interface ImageTags {
  description: string;
  subjects: string[];
  moods: Mood[];
  themes: string[];
  /** Free tags: subject, setting, light, colour. */
  tags: string[];
  /** 1-10: how well the photo stands alone as a feed post. */
  strength: number | null;
  notes: string[];
}

const SCHEMA_HINT =
  '{"description":"string","subjects":["string"],"tags":["string"],"strength":7,"moods":["reflective"],"themes":["theme-id"]}';

export function buildTagPrompt(page: InstagramPage): string {
  return [
    `Catalog this photograph for the Instagram page @${page.handle} (${page.niche}).`,
    "Describe only what is visible. Do not name a place, brand, or person unless it is written in the photo.",
    "You may name a plant, flower, animal, or dish when you are confident of it.",
    "Return JSON with:",
    "- description: one plain sentence, 10 to 30 words, about what the photo shows and its light.",
    "- subjects: 2 to 5 short nouns for the main things in the frame.",
    "- tags: 5 to 10 short lowercase tags (one to three words each) for the subject, setting, light, colour, and season, e.g. \"white flower\", \"hand\", \"morning light\", \"green\".",
    "- strength: a whole number from 1 to 10 for how well this photo stands alone as a feed post (sharpness, composition, light). Be strict: 8 or more only for a clear standout.",
    `- moods: 1 to 3 that the photo could carry, only from: ${MOODS.join(", ")}.`,
    `- themes: 0 to 2 page themes that truly fit, only from: ${page.themes.join(", ")}. Return [] if none fits; never force one.`,
  ].join("\n");
}

function stringList(value: unknown): string[] {
  const source = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return source
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Keep only values the app understands; report what was dropped so a person can fix it. */
export function validateTags(raw: unknown, page: InstagramPage): ImageTags {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("invalid_tags");
  }
  const record = raw as Record<string, unknown>;
  const description = typeof record.description === "string" ? record.description.trim() : "";
  if (!description) throw new Error("invalid_field:description");

  const notes: string[] = [];
  const moodSet = new Set<string>(MOODS);
  const moods = [...new Set(stringList(record.moods).map((mood) => mood.toLowerCase()))].filter(
    (mood): mood is Mood => moodSet.has(mood),
  );
  if (moods.length === 0) {
    notes.push("No mood was recognised, so this photo will not be picked until moods are set.");
  }

  const pageThemes = new Map(page.themes.map((theme) => [theme.toLowerCase(), theme]));
  const themes = [
    ...new Set(
      stringList(record.themes)
        .map((theme) => pageThemes.get(theme.toLowerCase()))
        .filter((theme): theme is string => Boolean(theme)),
    ),
  ].slice(0, 2);
  if (themes.length === 0) {
    notes.push("No page theme fits this photo; the planner can still use it under a new topic.");
  }

  const tags = [
    ...new Set(
      stringList(record.tags)
        .map((tag) => tag.toLowerCase().replace(/^#/, "").replace(/\s+/g, " ").trim())
        .filter((tag) => tag.length > 1 && tag.length <= 40 && tag.split(" ").length <= 3),
    ),
  ].slice(0, 10);
  const rawStrength = typeof record.strength === "string" ? Number(record.strength) : record.strength;
  const strength =
    typeof rawStrength === "number" && Number.isFinite(rawStrength)
      ? Math.min(10, Math.max(1, Math.round(rawStrength)))
      : null;

  return {
    description: description.slice(0, 400),
    subjects: stringList(record.subjects).slice(0, 6),
    moods,
    themes,
    tags,
    strength,
    notes,
  };
}

export async function tagImage(
  provider: AIProvider,
  jpegBytes: Buffer,
  page: InstagramPage,
): Promise<ImageTags> {
  const completion = await provider.analyzeImage({
    imageDataUrl: `data:image/jpeg;base64,${jpegBytes.toString("base64")}`,
    prompt: buildTagPrompt(page),
    jsonSchemaHint: SCHEMA_HINT,
  });
  return validateTags(parseJsonObject(completion.content), page);
}
