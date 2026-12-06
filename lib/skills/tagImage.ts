import type { AIProvider } from "@/lib/ai/provider";
import { parseJsonObject } from "@/lib/validation";
import { MOODS, type InstagramPage, type Mood } from "@/types/agent";

export interface ImageTags {
  description: string;
  subjects: string[];
  moods: Mood[];
  themes: string[];
  notes: string[];
}

const SCHEMA_HINT =
  '{"description":"string","subjects":["string"],"moods":["reflective"],"themes":["theme-id"]}';

export function buildTagPrompt(page: InstagramPage): string {
  return [
    `Catalog this photograph for the Instagram page @${page.handle} (${page.niche}).`,
    "Describe only what is visible. Do not name a place, brand, or person unless it is written in the photo.",
    "Return JSON with:",
    "- description: one plain sentence, 10 to 30 words, about what the photo shows and its light.",
    "- subjects: 2 to 5 short nouns for the main things in the frame.",
    `- moods: 1 to 3 that the photo could carry, only from: ${MOODS.join(", ")}.`,
    `- themes: 1 or 2 that clearly fit, only from: ${page.themes.join(", ")}. Return [] if none fits.`,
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
    notes.push(
      "No page theme fits this photo, so it will not be picked. Add a theme and topic for it, or retag it.",
    );
  }

  return {
    description: description.slice(0, 400),
    subjects: stringList(record.subjects).slice(0, 6),
    moods,
    themes,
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
