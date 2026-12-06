import { getDb, getMeta, setMeta, transaction } from "@/lib/db";
import { listAllMedia, type RemoteMedia } from "@/lib/instagram/client";
import { requireInstagramConfig } from "@/lib/instagram/config";
import { dHash } from "@/lib/library/imageProcessing";
import { matchLibraryToInstagram } from "@/lib/library/images";
import { backfillHashes } from "@/lib/workflows/ingestLibrary";
import { AgentError, type InstagramSyncReport } from "@/types/agent";

const DOWNLOAD_CONCURRENCY = 6;
const LAST_SYNC_KEY = "instagram_last_sync";

const globalForSync = globalThis as typeof globalThis & { __igSyncRunning?: boolean };

export function lastInstagramSync(): string | null {
  return getMeta(getDb(), LAST_SYNC_KEY) ?? null;
}

async function hashUrl(url: string): Promise<string | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) return null;
      return await dHash(Buffer.from(await response.arrayBuffer()));
    } catch {
      // retry once, then give up on this photo
    }
  }
  return null;
}

/** Run fn over items with at most `limit` running at once. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/**
 * Pull every post from Instagram, store captions, dates, formats and public counts, hash the
 * photos of posts not seen before, and match them to the library so already-posted photos are
 * never planned again. Counts are refreshed on every sync; photos are hashed once.
 */
export async function syncInstagram(): Promise<InstagramSyncReport> {
  if (globalForSync.__igSyncRunning) {
    throw new AgentError("An Instagram sync is already running.", 409);
  }
  globalForSync.__igSyncRunning = true;
  try {
    const config = requireInstagramConfig();
    const remote = await listAllMedia(config);
    const db = getDb();
    const now = new Date().toISOString();

    const known = new Map(
      (db.prepare("SELECT id, hashed FROM ig_media").all() as Array<{ id: string; hashed: number }>).map((row) => [
        row.id,
        row.hashed === 1,
      ]),
    );
    const toHash = remote.filter((media) => !known.get(media.id));

    const hashes = new Map<string, Array<string | null>>();
    await eachLimited(toHash, DOWNLOAD_CONCURRENCY, async (media: RemoteMedia) => {
      const slides: Array<string | null> = [];
      for (const url of media.imageUrls) slides.push(await hashUrl(url));
      hashes.set(media.id, slides);
    });

    let unreadable = 0;
    const seen = new Set(remote.map((media) => media.id));
    const removed = [...known.keys()].filter((id) => !seen.has(id));

    transaction(db, () => {
      const upsert = db.prepare(`
        INSERT INTO ig_media
          (id, media_type, product_type, caption, permalink, posted_at, like_count, comments_count, slide_count, hashed, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT (id) DO UPDATE SET
          media_type = excluded.media_type, product_type = excluded.product_type, caption = excluded.caption,
          permalink = excluded.permalink, posted_at = excluded.posted_at, like_count = excluded.like_count,
          comments_count = excluded.comments_count, slide_count = excluded.slide_count, synced_at = excluded.synced_at
      `);
      const saveHash = db.prepare(
        "INSERT OR REPLACE INTO ig_media_images (media_id, position, phash) VALUES (?, ?, ?)",
      );
      const markHashed = db.prepare("UPDATE ig_media SET hashed = 1 WHERE id = ?");

      for (const media of remote) {
        upsert.run(
          media.id,
          media.mediaType,
          media.productType,
          media.caption,
          media.permalink,
          media.postedAt,
          media.likeCount,
          media.commentsCount,
          Math.max(1, media.imageUrls.length),
          now,
        );
        const slides = hashes.get(media.id);
        if (!slides) continue;
        slides.forEach((phash, position) => {
          if (phash) saveHash.run(media.id, position, phash);
        });
        const missing = slides.filter((phash) => phash === null).length;
        unreadable += missing;
        // Retry the post next time if any photo could not be read.
        if (missing === 0) markHashed.run(media.id);
      }

      // Posts deleted on Instagram. The full list was read, so anything not in it is gone.
      const remove = db.prepare("DELETE FROM ig_media WHERE id = ?");
      for (const id of removed) remove.run(id);
      setMeta(db, LAST_SYNC_KEY, now);
    });

    await backfillHashes();
    const match = matchLibraryToInstagram();
    const matchedPhotos = (
      db.prepare("SELECT COUNT(*) AS n FROM images WHERE instagram_media_id IS NOT NULL").get() as { n: number }
    ).n;

    return {
      syncedAt: now,
      posts: remote.length,
      newPosts: remote.filter((media) => !known.has(media.id)).length,
      removedPosts: removed.length,
      photosHashed: [...hashes.values()].flat().filter(Boolean).length,
      unreadablePhotos: unreadable,
      matchedPhotos,
      markedPosted: match.markedPosted,
      conflicts: match.conflicts,
    };
  } finally {
    globalForSync.__igSyncRunning = false;
  }
}
