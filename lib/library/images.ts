import { getDb, transaction } from "@/lib/db";
import { hammingDistance, NEAR_DUPLICATE_DISTANCE } from "@/lib/library/imageProcessing";
import {
  AgentError,
  IMAGE_STATUSES,
  MOODS,
  type ImageRecord,
  type ImageStatus,
  type Mood,
} from "@/types/agent";

interface ImageRow {
  id: string;
  file: string;
  description: string;
  themes: string;
  moods: string;
  subjects: string;
  status: ImageStatus;
  locked_by: string | null;
}

function parseList(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function toRecord(row: ImageRow): ImageRecord {
  const moods = new Set<string>(MOODS);
  const record: ImageRecord = {
    id: row.id,
    file: row.file,
    description: row.description,
    themes: parseList(row.themes),
    moods: parseList(row.moods).filter((mood): mood is Mood => moods.has(mood)),
    subjects: parseList(row.subjects),
    status: row.status,
  };
  if (row.locked_by) record.lockedBy = row.locked_by;
  return record;
}

const RECORD_COLUMNS = "id, file, description, themes, moods, subjects, status, locked_by";

export function listImages(): ImageRecord[] {
  const rows = getDb()
    .prepare(`SELECT ${RECORD_COLUMNS} FROM images ORDER BY id`)
    .all() as unknown as ImageRow[];
  return rows.map(toRecord);
}

export function findImage(id: string): ImageRecord | null {
  const row = getDb()
    .prepare(`SELECT ${RECORD_COLUMNS} FROM images WHERE id = ?`)
    .get(id) as unknown as ImageRow | undefined;
  return row ? toRecord(row) : null;
}

/** Exact match on the bytes of the original upload or of the normalized file. */
export function findByHash(sourceSha256: string, sha256?: string): string | null {
  const row = getDb()
    .prepare("SELECT id FROM images WHERE source_sha256 = ? OR sha256 = ? LIMIT 1")
    .get(sourceSha256, sha256 ?? sourceSha256) as { id: string } | undefined;
  return row?.id ?? null;
}

export function findNearDuplicate(phash: string): { id: string; distance: number } | null {
  const rows = getDb()
    .prepare("SELECT id, phash FROM images WHERE phash IS NOT NULL")
    .all() as Array<{ id: string; phash: string }>;
  let best: { id: string; distance: number } | null = null;
  for (const row of rows) {
    const distance = hammingDistance(phash, row.phash);
    if (distance <= NEAR_DUPLICATE_DISTANCE && (!best || distance < best.distance)) {
      best = { id: row.id, distance };
    }
  }
  return best;
}

function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "photo";
}

/** A readable id from the file name, with a numeric suffix if it is taken. */
export function uniqueImageId(sourceName: string): string {
  const base = slugify(sourceName);
  const taken = getDb().prepare("SELECT 1 FROM images WHERE id = ? OR file = ?");
  let candidate = base;
  for (let n = 2; taken.get(candidate, `${candidate}.jpg`); n += 1) {
    candidate = `${base}-${n}`;
  }
  return candidate;
}

export interface NewImage {
  id: string;
  file: string;
  sourceName: string;
  sourceSha256: string;
  sha256: string;
  phash: string;
  width: number;
  height: number;
  description: string;
  themes: string[];
  moods: Mood[];
  subjects: string[];
}

export function insertImage(image: NewImage) {
  const now = new Date().toISOString();
  getDb()
    .prepare(`
      INSERT INTO images
        (id, file, source_name, source_sha256, sha256, phash, width, height,
         description, themes, moods, subjects, status, ingested_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?)
    `)
    .run(
      image.id,
      image.file,
      image.sourceName,
      image.sourceSha256,
      image.sha256,
      image.phash,
      image.width,
      image.height,
      image.description,
      JSON.stringify(image.themes),
      JSON.stringify(image.moods),
      JSON.stringify(image.subjects),
      now,
      now,
    );
}

export function listImagesMissingHashes(): Array<{ id: string; file: string }> {
  return getDb()
    .prepare("SELECT id, file FROM images WHERE phash IS NULL OR width IS NULL")
    .all() as Array<{ id: string; file: string }>;
}

export function saveImageHashes(
  id: string,
  values: { sha256: string; phash: string; width: number; height: number },
) {
  getDb()
    .prepare(
      "UPDATE images SET sha256 = ?, phash = ?, width = ?, height = ?, updated_at = ? WHERE id = ?",
    )
    .run(values.sha256, values.phash, values.width, values.height, new Date().toISOString(), id);
}

/**
 * Make the post's lock set exactly imageIds: lock the new ones, release the ones it
 * no longer uses. Throws (and changes nothing) if another post or a publish already
 * holds an image, so two drafts can never share a photo.
 */
export function syncPostLocks(postId: string, imageIds: string[]) {
  const db = getDb();
  transaction(db, () => {
    const now = new Date().toISOString();
    const wanted = new Set(imageIds);

    for (const id of wanted) {
      const row = db
        .prepare("SELECT status, locked_by FROM images WHERE id = ?")
        .get(id) as { status: ImageStatus; locked_by: string | null } | undefined;
      if (!row) {
        throw new AgentError(`The image ${id} is not in the library.`, 400);
      }
      if (row.status === "locked" && row.locked_by === postId) continue;
      if (row.status !== "available") {
        const why =
          row.status === "posted"
            ? "has already been posted"
            : row.status === "locked"
              ? "is already used by another draft"
              : "was rejected";
        throw new AgentError(`The image ${id} ${why}. Draft again to pick another photo.`, 409);
      }
      db.prepare(
        "UPDATE images SET status = 'locked', locked_by = ?, updated_at = ? WHERE id = ?",
      ).run(postId, now, id);
    }

    const held = db
      .prepare("SELECT id FROM images WHERE status = 'locked' AND locked_by = ?")
      .all(postId) as Array<{ id: string }>;
    const release = db.prepare(
      "UPDATE images SET status = 'available', locked_by = NULL, updated_at = ? WHERE id = ?",
    );
    for (const { id } of held) {
      if (!wanted.has(id)) release.run(now, id);
    }
  });
}

export function releasePostLocks(postId: string) {
  syncPostLocks(postId, []);
}

export function markImagesPosted(imageIds: string[]) {
  const db = getDb();
  transaction(db, () => {
    const update = db.prepare(
      "UPDATE images SET status = 'posted', locked_by = NULL, updated_at = ? WHERE id = ?",
    );
    const now = new Date().toISOString();
    for (const id of imageIds) update.run(now, id);
  });
}

export function imageStatusCounts(): Record<ImageStatus, number> {
  const counts = Object.fromEntries(IMAGE_STATUSES.map((status) => [status, 0])) as Record<
    ImageStatus,
    number
  >;
  const rows = getDb()
    .prepare("SELECT status, COUNT(*) AS n FROM images GROUP BY status")
    .all() as Array<{ status: ImageStatus; n: number }>;
  for (const row of rows) counts[row.status] = row.n;
  return counts;
}
