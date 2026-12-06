import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import path from "path";
import sharp from "sharp";

import { AIProviderError, getAIProvider, trackModelCall, type AIProvider } from "@/lib/ai/provider";
import { FILES_DIR, INBOX_DIR, loadInstagramPage, resolveImageFile } from "@/lib/library/content";
import {
  findByHash,
  findNearDuplicate,
  imageStatusCounts,
  insertImage,
  listImagesMissingHashes,
  matchLibraryToInstagram,
  saveImageHashes,
  uniqueImageId,
} from "@/lib/library/images";
import {
  dHash,
  ImageRejectedError,
  normalizeForInstagram,
  sha256,
} from "@/lib/library/imageProcessing";
import { startRun } from "@/lib/runs/store";
import { tagImage } from "@/lib/skills/tagImage";
import {
  AgentError,
  type CallEvent,
  type IngestOutcome,
  type IngestReport,
  type InstagramPage,
  type LibraryStats,
} from "@/types/agent";

/** Originals are never deleted: they move into one of these after a run. */
const PROCESSED_DIR = path.join(INBOX_DIR, "processed");
const DUPLICATES_DIR = path.join(INBOX_DIR, "duplicates");
const REJECTED_DIR = path.join(INBOX_DIR, "rejected");

const READABLE = /\.(jpe?g|png|webp|avif|tiff?|gif)$/i;
/** Listed so the person gets a clear message instead of silence. */
const UNSUPPORTED = /\.(heic|heif|dng|cr2|cr3|nef|arw|raf|orf|rw2)$/i;

const globalForIngest = globalThis as typeof globalThis & { __ingestRunning?: boolean };

function pendingInboxFiles(): string[] {
  if (!existsSync(INBOX_DIR)) return [];
  return readdirSync(INBOX_DIR)
    .filter((name) => !name.startsWith("."))
    .filter((name) => READABLE.test(name) || UNSUPPORTED.test(name))
    .filter((name) => statSync(path.join(INBOX_DIR, name)).isFile())
    .sort();
}

export function libraryStats(): LibraryStats {
  return { images: imageStatusCounts(), inboxPending: pendingInboxFiles().length };
}

function moveOriginal(name: string, folder: string) {
  mkdirSync(folder, { recursive: true });
  const parsed = path.parse(name);
  let target = path.join(folder, name);
  // Runtime paths inside content/inbox; tell the bundler not to trace the whole project.
  for (let n = 2; existsSync(/*turbopackIgnore: true*/ target); n += 1) {
    target = path.join(folder, `${parsed.name}-${n}${parsed.ext}`);
  }
  renameSync(/*turbopackIgnore: true*/ path.join(INBOX_DIR, name), /*turbopackIgnore: true*/ target);
}

/** Fill hashes and sizes for images that came from the old manifest. */
/** Hash library photos that have none yet (legacy manifest photos). */
export async function backfillHashes(): Promise<number> {
  let count = 0;
  for (const image of listImagesMissingHashes()) {
    const absolute = resolveImageFile(image);
    if (!existsSync(absolute)) continue;
    const bytes = readFileSync(absolute);
    const metadata = await sharp(bytes).metadata();
    saveImageHashes(image.id, {
      sha256: sha256(bytes),
      phash: await dHash(bytes),
      width: metadata.autoOrient?.width ?? metadata.width ?? 0,
      height: metadata.autoOrient?.height ?? metadata.height ?? 0,
    });
    count += 1;
  }
  return count;
}

async function ingestOne(
  name: string,
  page: InstagramPage,
  provider: AIProvider,
  emit: (event: CallEvent) => void,
): Promise<IngestOutcome> {
  if (UNSUPPORTED.test(name)) {
    moveOriginal(name, REJECTED_DIR);
    return {
      file: name,
      status: "failed",
      reason: "This format cannot be read here. Export it as JPEG and drop it in the inbox again.",
    };
  }

  const original = readFileSync(path.join(INBOX_DIR, name));
  const sourceSha256 = sha256(original);
  const exact = findByHash(sourceSha256);
  if (exact) {
    moveOriginal(name, DUPLICATES_DIR);
    return { file: name, status: "duplicate", duplicateOf: exact, reason: "Same file is already in the library." };
  }

  let normalized: Awaited<ReturnType<typeof normalizeForInstagram>>;
  try {
    normalized = await normalizeForInstagram(original);
  } catch (error) {
    if (error instanceof ImageRejectedError) {
      moveOriginal(name, REJECTED_DIR);
      return { file: name, status: "failed", reason: error.message };
    }
    throw error;
  }

  const phash = await dHash(normalized.bytes);
  const near = findNearDuplicate(phash);
  if (near) {
    moveOriginal(name, DUPLICATES_DIR);
    return {
      file: name,
      status: "duplicate",
      duplicateOf: near.id,
      reason: `Looks like the same photo as ${near.id}. Moved to content/inbox/duplicates.`,
    };
  }

  // Provider errors propagate: the original stays in the inbox to retry next run.
  const tags = await trackModelCall({ purpose: "Tag photo", inputSummary: name, emit }, () =>
    tagImage(provider, normalized.bytes, page),
  );

  const id = uniqueImageId(name);
  const file = `${id}.jpg`;
  const target = path.join(FILES_DIR, file);
  mkdirSync(FILES_DIR, { recursive: true });
  writeFileSync(target, normalized.bytes, { flag: "wx" });
  try {
    insertImage({
      id,
      file,
      sourceName: name,
      sourceSha256,
      sha256: sha256(normalized.bytes),
      phash,
      sourcePhash: await dHash(original),
      width: normalized.width,
      height: normalized.height,
      description: tags.description,
      themes: tags.themes,
      moods: tags.moods,
      subjects: tags.subjects,
    });
  } catch (error) {
    unlinkSync(target);
    throw error;
  }

  moveOriginal(name, PROCESSED_DIR);
  return { file: name, status: "ingested", imageId: id, notes: [...normalized.notes, ...tags.notes] };
}

/**
 * Scan content/inbox once: skip duplicates, normalise each photo for Instagram,
 * tag it with the vision model, and add it to the library as available.
 * Runs one photo at a time; a second call while one is running is refused.
 */
export async function ingestLibrary(provider: AIProvider = getAIProvider()): Promise<IngestReport> {
  if (globalForIngest.__ingestRunning) {
    throw new AgentError("An ingest is already running. Wait for it to finish.", 409);
  }
  globalForIngest.__ingestRunning = true;

  try {
    mkdirSync(INBOX_DIR, { recursive: true });
    const page = loadInstagramPage();
    const backfilled = await backfillHashes();
    const outcomes: IngestOutcome[] = [];
    const pending = pendingInboxFiles();
    const run = pending.length > 0 ? startRun("ingest", `${pending.length} file${pending.length === 1 ? "" : "s"} in the inbox`) : null;
    const emit = run ? run.emit() : () => {};

    for (const name of pending) {
      try {
        outcomes.push(await ingestOne(name, page, provider, emit));
      } catch (error) {
        if (error instanceof AIProviderError) {
          outcomes.push({ file: name, status: "failed", reason: `${error.message} It stays in the inbox.` });
          // Without a key every other photo would fail the same way.
          if (error.kind === "missing_key") break;
          continue;
        }
        const reason =
          error instanceof Error && (error.message.startsWith("invalid_") || error.message === "malformed_json")
            ? "The model's description could not be read. It stays in the inbox; ingest again to retry."
            : error instanceof AgentError
              ? error.message
              : "This photo could not be added. It stays in the inbox.";
        outcomes.push({ file: name, status: "failed", reason });
      }
    }

    // New photos may already be on Instagram; the last sync's hashes say so.
    matchLibraryToInstagram();
    const failed = outcomes.filter((outcome) => outcome.status === "failed").length;
    run?.finish(
      failed === 0
        ? { status: "completed" }
        : { status: "failed", error: `${failed} of ${outcomes.length} file${outcomes.length === 1 ? "" : "s"} could not be added.` },
    );
    return { outcomes, backfilled };
  } finally {
    globalForIngest.__ingestRunning = false;
  }
}
