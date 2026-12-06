import { getDb, getMeta } from "@/lib/db";
import { localDay, localTime } from "@/lib/planner/schedule";
import type { InstagramReview, ReviewGroup, ReviewPost } from "@/types/agent";

const DAY = 86_400_000;
/** Engagement is compared over this window: follower count drifts over longer spans. */
const ENGAGEMENT_DAYS = 180;
/** Groups with fewer posts than this are reported but marked as too small to compare. */
const MIN_GROUP = 5;
export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

interface MediaRow {
  id: string;
  media_type: string;
  product_type: string | null;
  caption: string;
  permalink: string | null;
  posted_at: string;
  like_count: number | null;
  comments_count: number | null;
}

function formatOf(row: MediaRow): "single" | "carousel" | "reel" {
  if (row.media_type === "CAROUSEL_ALBUM") return "carousel";
  if (row.media_type === "VIDEO" || row.product_type === "REELS") return "reel";
  return "single";
}

function engagement(row: MediaRow): number {
  return (row.like_count ?? 0) + (row.comments_count ?? 0);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The time-of-day group a local "HH:MM" falls in, as used in the review. */
export function timeOfDay(time: string): string {
  const hour = Number(time.slice(0, 2));
  if (hour >= 6 && hour < 12) return "morning (6-12)";
  if (hour >= 12 && hour < 17) return "afternoon (12-17)";
  if (hour >= 17 && hour < 21) return "evening (17-21)";
  return "night (21-6)";
}

function groupBy(rows: MediaRow[], key: (row: MediaRow) => string, order?: string[]): ReviewGroup[] {
  const groups = new Map<string, number[]>();
  for (const row of rows) {
    const name = key(row);
    groups.set(name, [...(groups.get(name) ?? []), engagement(row)]);
  }
  const names = order ? order.filter((name) => groups.has(name)) : [...groups.keys()].sort();
  return names.map((name) => {
    const values = groups.get(name)!;
    return { name, posts: values.length, medianEngagement: median(values), enoughData: values.length >= MIN_GROUP };
  });
}

function clip(text: string, max = 90): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

function wordCount(caption: string): number {
  return caption.replace(/#[\p{L}\p{N}_]+/gu, "").trim().split(/\s+/).filter(Boolean).length;
}

/**
 * What the account's own history says, from the last Instagram sync: cadence, format mix,
 * timing, and likes + comments by group. Null until the first sync.
 * Plain numbers only; the planner and the person decide what they mean.
 */
export function buildInstagramReview(timeZone: string, now = new Date()): InstagramReview | null {
  const db = getDb();
  const syncedAt = getMeta(db, "instagram_last_sync");
  if (!syncedAt) return null;

  const rows = db
    .prepare(
      "SELECT id, media_type, product_type, caption, permalink, posted_at, like_count, comments_count FROM ig_media ORDER BY posted_at DESC",
    )
    .all() as unknown as MediaRow[];

  const themeRows = db
    .prepare(
      "SELECT DISTINCT m.media_id, img.themes FROM ig_media_images m JOIN images img ON img.id = m.image_id",
    )
    .all() as Array<{ media_id: string; themes: string }>;
  const themes = new Map<string, Set<string>>();
  for (const row of themeRows) {
    const set = themes.get(row.media_id) ?? new Set<string>();
    for (const theme of JSON.parse(row.themes) as string[]) set.add(theme);
    themes.set(row.media_id, set);
  }

  const age = (row: MediaRow) => (now.getTime() - Date.parse(row.posted_at)) / DAY;
  const within = (days: number) => rows.filter((row) => age(row) <= days);
  const when = (row: MediaRow) => {
    const instant = new Date(row.posted_at);
    return { day: localDay(instant, timeZone), time: localTime(instant, timeZone) };
  };
  const view = (row: MediaRow): ReviewPost => {
    const { day, time } = when(row);
    return {
      when: `${WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()]} ${day} ${time}`,
      format: formatOf(row),
      caption: clip(row.caption),
      likes: row.like_count,
      comments: row.comments_count,
      themes: [...(themes.get(row.id) ?? [])],
      permalink: row.permalink,
    };
  };

  const last90 = within(90);
  const recentWindow = within(ENGAGEMENT_DAYS);
  const last = rows[0];
  const tags = new Map<string, number>();
  for (const row of last90) {
    for (const tag of row.caption.match(/#[\p{L}\p{N}_]+/gu) ?? []) {
      const key = tag.toLowerCase();
      tags.set(key, (tags.get(key) ?? 0) + 1);
    }
  }
  const byFormat = (list: MediaRow[]) =>
    list.reduce<Record<string, number>>((acc, row) => ({ ...acc, [formatOf(row)]: (acc[formatOf(row)] ?? 0) + 1 }), {});

  return {
    syncedAt,
    totalPosts: rows.length,
    firstPost: rows.length ? when(rows[rows.length - 1]!).day : null,
    lastPost: last ? view(last).when : null,
    daysSinceLastPost: last ? Math.floor(age(last)) : null,
    cadence: {
      last30Days: within(30).length,
      last90Days: last90.length,
      perWeekLast12Weeks: Math.round((within(84).length / 12) * 10) / 10,
    },
    formatsLast90Days: byFormat(last90),
    engagement: {
      metric: "likes + comments per post",
      includesReachAndSaves: false,
      windowDays: ENGAGEMENT_DAYS,
      posts: recentWindow.length,
      median: median(recentWindow.map(engagement)),
      byFormat: groupBy(recentWindow, formatOf, ["single", "carousel", "reel"]),
      byWeekday: groupBy(recentWindow, (row) => WEEKDAYS[new Date(`${when(row).day}T00:00:00Z`).getUTCDay()]!, WEEKDAYS),
      byTimeOfDay: groupBy(recentWindow, (row) => timeOfDay(when(row).time), [
        "morning (6-12)",
        "afternoon (12-17)",
        "evening (17-21)",
        "night (21-6)",
      ]),
      minGroupSize: MIN_GROUP,
    },
    topPosts: [...recentWindow].sort((a, b) => engagement(b) - engagement(a)).slice(0, 5).map(view),
    recent: rows.slice(0, 10).map(view),
    captions: {
      medianWords: median(last90.map((row) => wordCount(row.caption))),
      topHashtags: [...tags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([tag, uses]) => ({ tag, uses })),
    },
  };
}
