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
  instagram_media_id: string | null;
  tags: string;
  strength: number | null;
  captured_at: string | null;
  series_id: string | null;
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
    tags: parseList(row.tags),
    strength: row.strength,
    capturedAt: row.captured_at,
    seriesId: row.series_id,
  };
  if (row.locked_by) record.lockedBy = row.locked_by;
  if (row.instagram_media_id) record.instagramMediaId = row.instagram_media_id;
  return record;
}

const RECORD_COLUMNS =
  "id, file, description, themes, moods, subjects, status, locked_by, instagram_media_id, tags, strength, captured_at, series_id";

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
  /** dHash of the original before cropping, for matching Instagram copies. */
  sourcePhash: string;
  width: number;
  height: number;
  description: string;
  themes: string[];
  moods: Mood[];
  subjects: string[];
  tags: string[];
  strength: number | null;
  capturedAt: string | null;
}

export function insertImage(image: NewImage) {
  const now = new Date().toISOString();
  getDb()
    .prepare(`
      INSERT INTO images
        (id, file, source_name, source_sha256, sha256, phash, source_phash, width, height,
         description, themes, moods, subjects, tags, strength, captured_at, tagged_at, status, ingested_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?)
    `)
    .run(
      image.id,
      image.file,
      image.sourceName,
      image.sourceSha256,
      image.sha256,
      image.phash,
      image.sourcePhash,
      image.width,
      image.height,
      image.description,
      JSON.stringify(image.themes),
      JSON.stringify(image.moods),
      JSON.stringify(image.subjects),
      JSON.stringify(image.tags),
      image.strength,
      image.capturedAt,
      now,
      now,
      now,
    );
}

/** Photos to (re)tag: never tagged with tags and strength, or every non-rejected photo. */
export function listImagesToTag(all: boolean): Array<{ id: string; file: string; sourceName: string | null; capturedAt: string | null }> {
  return (
    getDb()
      .prepare(
        `SELECT id, file, source_name, captured_at FROM images WHERE status != 'rejected' ${all ? "" : "AND tagged_at IS NULL"} ORDER BY id`,
      )
      .all() as Array<{ id: string; file: string; source_name: string | null; captured_at: string | null }>
  ).map((row) => ({ id: row.id, file: row.file, sourceName: row.source_name, capturedAt: row.captured_at }));
}

export function updateImageTags(
  id: string,
  tags: { description: string; subjects: string[]; moods: Mood[]; themes: string[]; tags: string[]; strength: number | null },
  capturedAt: string | null,
) {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE images SET description = ?, subjects = ?, moods = ?, themes = ?, tags = ?, strength = ?,
         captured_at = COALESCE(?, captured_at), tagged_at = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      tags.description,
      JSON.stringify(tags.subjects),
      JSON.stringify(tags.moods),
      JSON.stringify(tags.themes),
      JSON.stringify(tags.tags),
      tags.strength,
      capturedAt,
      now,
      now,
      id,
    );
}

/** Every photo's capture time and hash, for grouping into series. */
export function listSeriesInputs(): Array<{ id: string; capturedAt: string | null; phash: string | null }> {
  return (
    getDb().prepare("SELECT id, captured_at, phash FROM images WHERE status != 'rejected'").all() as Array<{
      id: string;
      captured_at: string | null;
      phash: string | null;
    }>
  ).map((row) => ({ id: row.id, capturedAt: row.captured_at, phash: row.phash }));
}

export function saveSeries(assignments: Map<string, string | null>) {
  const db = getDb();
  transaction(db, () => {
    const update = db.prepare("UPDATE images SET series_id = ? WHERE id = ?");
    for (const [id, seriesId] of assignments) update.run(seriesId, id);
  });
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
    // A released photo that the Instagram sync found on the page is posted, not unused.
    const release = db.prepare(
      "UPDATE images SET status = CASE WHEN instagram_media_id IS NULL THEN 'available' ELSE 'posted' END, locked_by = NULL, updated_at = ? WHERE id = ?",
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

/**
 * dHash distance at or below which a library photo counts as the same as an Instagram copy.
 * Measured on this account: Instagram copies vs re-encoded or 2%-cropped versions scored 0-8;
 * different posts scored 9 or more except for a handful of reposts and near-identical shots.
 */
export const INSTAGRAM_MATCH_DISTANCE = 8;

export interface InstagramMatchResult {
  /** Unused photos now marked posted. */
  markedPosted: string[];
  /** Photos held by a plan item or post that are already on Instagram. */
  conflicts: Array<{ imageId: string; lockedBy: string; mediaId: string }>;
}

/**
 * Match every hashed Instagram photo against the library. A match records the Instagram post on
 * the photo; an unused photo becomes posted. Held photos keep their lock (the user decides) and
 * are reported, and they become posted when released.
 */
export function matchLibraryToInstagram(): InstagramMatchResult {
  const db = getDb();
  return transaction(db, () => {
    const library = db
      .prepare("SELECT id, phash, source_phash, status, locked_by, instagram_media_id FROM images WHERE phash IS NOT NULL")
      .all() as Array<{
        id: string;
        phash: string;
        source_phash: string | null;
        status: ImageStatus;
        locked_by: string | null;
        instagram_media_id: string | null;
      }>;
    const remote = db
      .prepare("SELECT m.media_id, m.position, m.phash, i.posted_at FROM ig_media_images m JOIN ig_media i ON i.id = m.media_id ORDER BY i.posted_at")
      .all() as Array<{ media_id: string; position: number; phash: string; posted_at: string }>;

    const now = new Date().toISOString();
    const setRemote = db.prepare("UPDATE ig_media_images SET image_id = ?, distance = ? WHERE media_id = ? AND position = ?");
    // Earliest post wins, so a photo reposted later still points at its first appearance.
    const firstMedia = new Map<string, string>();
    for (const entry of remote) {
      let best: { id: string; distance: number } | null = null;
      for (const image of library) {
        // Compare with both the library crop and the uncropped original; the closer one counts.
        const distance = Math.min(
          hammingDistance(entry.phash, image.phash),
          image.source_phash ? hammingDistance(entry.phash, image.source_phash) : 64,
        );
        if (distance <= INSTAGRAM_MATCH_DISTANCE && (!best || distance < best.distance)) best = { id: image.id, distance };
      }
      setRemote.run(best?.id ?? null, best?.distance ?? null, entry.media_id, entry.position);
      if (best && !firstMedia.has(best.id)) firstMedia.set(best.id, entry.media_id);
    }

    const result: InstagramMatchResult = { markedPosted: [], conflicts: [] };
    const record = db.prepare("UPDATE images SET instagram_media_id = ?, updated_at = ? WHERE id = ?");
    const post = db.prepare("UPDATE images SET status = 'posted', locked_by = NULL, updated_at = ? WHERE id = ?");
    for (const image of library) {
      const mediaId = firstMedia.get(image.id) ?? null;
      if (mediaId !== image.instagram_media_id) record.run(mediaId, now, image.id);
      if (!mediaId) continue;
      if (image.status === "available") {
        post.run(now, image.id);
        result.markedPosted.push(image.id);
      } else if (image.status === "locked" && image.locked_by) {
        result.conflicts.push({ imageId: image.id, lockedBy: image.locked_by, mediaId });
      }
    }
    return result;
  });
}

export function tagCounts(): { untagged: number; series: number } {
  const row = getDb()
    .prepare(
      "SELECT SUM(tagged_at IS NULL) AS untagged, COUNT(DISTINCT series_id) AS series FROM images WHERE status != 'rejected'",
    )
    .get() as { untagged: number | null; series: number };
  return { untagged: row.untagged ?? 0, series: row.series };
}

/**
 * Photos whose file was deleted from the library folder. One that is unused, or held only by a
 * proposed plan item, is removed from the library so it is never planned again. One in an
 * approved or posted item is kept as history. Returns the ids removed.
 */
export function forgetPhotosWithoutFiles(fileExists: (image: { id: string; file: string }) => boolean): string[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT i.id, i.file FROM images i
       LEFT JOIN plan_items p ON i.locked_by = 'plan-item:' || p.id
       WHERE i.status = 'available' OR (i.status = 'locked' AND p.status = 'proposed')`,
    )
    .all() as Array<{ id: string; file: string }>;
  const gone = rows.filter((row) => !fileExists(row)).map((row) => row.id);
  if (gone.length === 0) return [];
  transaction(db, () => {
    const remove = db.prepare("DELETE FROM images WHERE id = ?");
    const unmatch = db.prepare("DELETE FROM ig_media_images WHERE image_id = ?");
    for (const id of gone) {
      unmatch.run(id);
      remove.run(id);
    }
  });
  return gone;
}
