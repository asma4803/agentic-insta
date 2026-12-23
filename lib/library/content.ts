import { existsSync, readFileSync } from "fs";
import path from "path";

import { findImage, forgetPhotosWithoutFiles, listImages } from "@/lib/library/images";
import {
  DEFAULT_POSTING_WINDOWS,
  isValidLocalTime,
  isValidTimeZone,
} from "@/lib/planner/schedule";
import { AgentError, type ImageRecord, type InstagramPage, type PageSummary } from "@/types/agent";

const CONTENT_ROOT = path.join(process.cwd(), "content");
const PAGE_PATH = path.join(CONTENT_ROOT, "page", "instagram.json");
/** The photographer's own notes on what to post; the agent reads it before each plan. */
export const TOPICS_FILE = path.join(CONTENT_ROOT, "library", "topics.md");
/** What every plan should follow: the photographer's own notes plus a section learned from feedback. */
export const PREFERENCES_FILE = path.join(CONTENT_ROOT, "library", "preferences.md");
const IMAGES_DIR = path.join(CONTENT_ROOT, "library", "images");
export const FILES_DIR = path.join(IMAGES_DIR, "files");
export const INBOX_DIR = path.join(CONTENT_ROOT, "inbox");

function readJson(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch {
    throw new AgentError(
      `The library file ${path.relative(process.cwd(), filePath)} could not be read.`,
      500,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(raw: Record<string, unknown>, field: string, file: string): string {
  const value = raw[field];
  if (typeof value !== "string" || !value.trim()) {
    throw new AgentError(`${file} is missing ${field}.`, 500);
  }
  return value.trim();
}

function requireStringList(raw: Record<string, unknown>, field: string, file: string): string[] {
  const value = raw[field];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new AgentError(`${file} is missing a list of ${field}.`, 500);
  }
  return value.map((item) => item.trim());
}

export function loadInstagramPage(): InstagramPage {
  if (!existsSync(PAGE_PATH)) {
    throw new AgentError(
      "The Instagram page is not configured. Add content/page/instagram.json.",
      500,
    );
  }

  const raw = readJson(PAGE_PATH);
  if (!isRecord(raw)) {
    throw new AgentError("content/page/instagram.json must be a JSON object.", 500);
  }

  const captionLength = raw.captionLength;
  if (captionLength !== "short" && captionLength !== "medium") {
    throw new AgentError(
      "content/page/instagram.json captionLength must be short or medium.",
      500,
    );
  }

  const themes = requireStringList(raw, "themes", "content/page/instagram.json");
  if (themes.length === 0) {
    throw new AgentError("The Instagram page has no themes.", 500);
  }

  return {
    handle: requireString(raw, "handle", "content/page/instagram.json").replace(/^@/, ""),
    displayName: requireString(raw, "displayName", "content/page/instagram.json"),
    niche: requireString(raw, "niche", "content/page/instagram.json"),
    audience: requireString(raw, "audience", "content/page/instagram.json"),
    voice: requireString(raw, "voice", "content/page/instagram.json"),
    language: requireString(raw, "language", "content/page/instagram.json"),
    themes,
    captionLength,
    alwaysHashtags: requireStringList(raw, "alwaysHashtags", "content/page/instagram.json"),
    neverHashtags: requireStringList(raw, "neverHashtags", "content/page/instagram.json"),
    avoid: requireStringList(raw, "avoid", "content/page/instagram.json"),
    timezone: readTimezone(raw),
    postingWindows: readPostingWindows(raw),
  };
}

function readTimezone(raw: Record<string, unknown>): string {
  const fallback = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  if (raw.timezone === undefined) return fallback;
  if (typeof raw.timezone !== "string" || !isValidTimeZone(raw.timezone.trim())) {
    throw new AgentError(
      'content/page/instagram.json timezone must be an IANA zone such as "Asia/Karachi".',
      500,
    );
  }
  return raw.timezone.trim();
}

function readPostingWindows(raw: Record<string, unknown>): InstagramPage["postingWindows"] {
  if (raw.postingWindows === undefined) return DEFAULT_POSTING_WINDOWS;
  const value = raw.postingWindows;
  const label = "content/page/instagram.json postingWindows";
  if (!isRecord(value)) throw new AgentError(`${label} must be an object.`, 500);
  const read = (key: "weekday" | "weekend") => {
    const times = requireStringList(value, key, label);
    if (times.length === 0 || times.some((time) => !isValidLocalTime(time))) {
      throw new AgentError(`${label}.${key} must list times like "19:30".`, 500);
    }
    return times;
  };
  return { weekday: read("weekday"), weekend: read("weekend") };
}

/**
 * The library lives in the database, so a photo deleted from the folder would otherwise stay
 * plannable. Remove unused or merely proposed photos whose file is gone; returns their ids.
 */
export function forgetDeletedPhotos(): string[] {
  return forgetPhotosWithoutFiles((image) => {
    try {
      return existsSync(resolveImageFile(image));
    } catch {
      return true; // A path outside the folder is an error elsewhere, not a deletion.
    }
  });
}

/** Every image in the library, whatever its status. Selection filters by status. */
export function loadImages(): ImageRecord[] {
  return listImages();
}

export function resolveImageFile(record: Pick<ImageRecord, "id" | "file">): string {
  const absolute = path.resolve(FILES_DIR, record.file);
  const relative = path.relative(FILES_DIR, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new AgentError(`Image ${record.id} points outside the library folder.`, 500);
  }
  return absolute;
}

export function assertLibraryReady(images: ImageRecord[]): void {
  const available = images.filter((image) => image.status === "available");
  if (available.length === 0) {
    throw new AgentError(
      images.length === 0
        ? "The image library is empty. Put photos in content/inbox and ingest them."
        : "Every photo in the library is already used or posted. Put new photos in content/inbox and ingest them.",
      409,
    );
  }
  // Topics are optional: they come from topics.md, and the planner can propose its own.
}

/**
 * The page profile must be valid to render anything. Library problems (no photos,
 * all used, no matching topic) are returned as a message so the UI can still offer ingest.
 */
export function loadPageSummary(): { page: PageSummary; libraryProblem: string | null } {
  const page = loadInstagramPage();
  const summary = {
    handle: page.handle,
    displayName: page.displayName,
    niche: page.niche,
  };
  try {
    assertLibraryReady(loadImages());
    return { page: summary, libraryProblem: null };
  } catch (error) {
    if (error instanceof AgentError) return { page: summary, libraryProblem: error.message };
    throw error;
  }
}

export function getImageFile(id: string): { absolutePath: string; mime: string } | null {
  const record = findImage(id);
  if (!record) return null;
  const absolutePath = resolveImageFile(record);
  if (!existsSync(absolutePath)) return null;
  const extension = path.extname(absolutePath).toLowerCase();
  const mime =
    extension === ".png"
      ? "image/png"
      : extension === ".webp"
        ? "image/webp"
        : extension === ".jpg" || extension === ".jpeg"
          ? "image/jpeg"
          : null;
  if (!mime) return null;
  return { absolutePath, mime };
}
