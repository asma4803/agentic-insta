import { getDb } from "@/lib/db";

/**
 * Captions the photographer actually wrote, to show the caption model the page's voice:
 * the best-received Instagram captions of the last year, then captions of items marked posted.
 * Hashtags are removed; very short or very long captions are skipped.
 */
export function voiceExamples(limit = 6, now = new Date()): string[] {
  const db = getDb();
  const since = new Date(now.getTime() - 365 * 86_400_000).toISOString();
  const fromInstagram = (
    db
      .prepare(
        `SELECT caption FROM ig_media WHERE posted_at >= ? AND caption != ''
         ORDER BY COALESCE(like_count, 0) + COALESCE(comments_count, 0) DESC LIMIT 40`,
      )
      .all(since) as Array<{ caption: string }>
  ).map((row) => row.caption);
  const fromPlans = (
    db
      .prepare("SELECT json_extract(copy, '$.caption') AS caption FROM plan_items WHERE status = 'posted' ORDER BY posted_at DESC LIMIT 10")
      .all() as Array<{ caption: string | null }>
  ).map((row) => row.caption ?? "");

  const seen = new Set<string>();
  const examples: string[] = [];
  for (const raw of [...fromInstagram, ...fromPlans]) {
    const text = raw.replace(/(^|\s)#[\p{L}\p{N}_]+/gu, " ").replace(/\s+/g, " ").trim();
    const words = text.split(" ").filter(Boolean).length;
    const key = text.toLowerCase();
    if (words < 3 || words > 60 || seen.has(key)) continue;
    seen.add(key);
    examples.push(text);
    if (examples.length >= limit) break;
  }
  return examples;
}

/**
 * Captions already used: every caption on the Instagram page (from the last sync) and every
 * approved or posted plan item. A line of the photographer's that opens one of these is not
 * offered for a new caption.
 */
export function usedCaptions(): string[] {
  const db = getDb();
  const fromInstagram = db.prepare("SELECT caption FROM ig_media WHERE caption != ''").all() as Array<{ caption: string }>;
  const fromPlans = db
    .prepare("SELECT json_extract(copy, '$.caption') AS caption FROM plan_items WHERE status IN ('approved', 'posted')")
    .all() as Array<{ caption: string | null }>;
  return [...fromInstagram, ...fromPlans].map((row) => row.caption ?? "").filter(Boolean);
}
