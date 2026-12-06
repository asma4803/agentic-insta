import { readInstagramConnection } from "@/lib/instagram/config";
import { buildInstagramReview } from "@/lib/instagram/review";
import { localDay, localTime, slotLabel } from "@/lib/planner/schedule";
import { listApprovedItems, listPostedItems } from "@/lib/planner/store";
import type { InstagramEngagement, InstagramPage, InstagramReview, ReviewPost, Topic } from "@/types/agent";
import type { PlanItem } from "@/types/plan";

export interface PageProfile {
  page: {
    handle: string;
    niche: string;
    audience: string;
    voice: string;
    language: string;
    captionLength: string;
    themes: string[];
    avoid: string[];
    timezone: string;
  };
  history: {
    postsMarkedPosted: number;
    lastPosted: string | null;
    daysSinceLastPost: number | null;
    recent: Array<{ when: string; format: string; theme: string; topic: string; mood: string }>;
    formatCounts: Record<string, number>;
    themeCounts: Record<string, number>;
  };
  alreadyScheduled: Array<{ when: string; format: string; theme: string; topic: string }>;
  /** The account's own Instagram history from the last sync; null if never synced. */
  instagram: (Omit<InstagramReview, "engagement" | "topPosts" | "recent"> & {
    topPosts: Array<Omit<ReviewPost, "permalink">>;
    recent: Array<Omit<ReviewPost, "permalink">>;
  }) | null;
  /** Likes + comments by format, weekday, and time of day; null without a sync. No reach or saves. */
  performance: InstagramEngagement | null;
  /** Plain statements of what the plan can and cannot rely on. Shown to you with the plan. */
  dataNotes: string[];
}

function count(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

function when(item: PlanItem, timeZone: string): string {
  const instant = new Date(item.postedAt ?? item.scheduledAt);
  return slotLabel(localDay(instant, timeZone), localTime(instant, timeZone));
}

export function buildPageProfile(page: InstagramPage, topics: Topic[], now = new Date()): PageProfile {
  const themeOf = new Map(topics.map((topic) => [topic.id, topic.theme]));
  const posted = listPostedItems(30);
  const scheduled = listApprovedItems().filter(
    (item) => new Date(item.scheduledAt).getTime() > now.getTime(),
  );

  const last = posted[0];
  const lastInstant = last ? new Date(last.postedAt ?? last.scheduledAt) : null;
  const appDaysSince = lastInstant
    ? Math.floor((now.getTime() - lastInstant.getTime()) / 86_400_000)
    : null;
  const review = buildInstagramReview(page.timezone, now);
  const igDaysSince = review?.daysSinceLastPost ?? null;
  const daysSince =
    appDaysSince === null ? igDaysSince : igDaysSince === null ? appDaysSince : Math.min(appDaysSince, igDaysSince);

  const dataNotes: string[] = [];
  if (review) {
    const synced = new Date(review.syncedAt);
    dataNotes.push(
      `Instagram history: ${review.totalPosts} posts, synced ${localDay(synced, page.timezone)} ${localTime(synced, page.timezone)}. ` +
        `Engagement means likes + comments over the last ${review.engagement.windowDays} days (${review.engagement.posts} posts); ` +
        "reach, saves, and follower activity are not available, so timing and format advice is a hint, not a measurement.",
    );
  } else {
    dataNotes.push(
      readInstagramConnection().connection.ready
        ? "Instagram is connected but not synced yet, so the plan does not use your posting history or engagement. Run Sync Instagram first."
        : "Instagram is not connected, so there is no engagement data (reach, saves, follower activity). Timing uses general posting windows, not your audience's.",
    );
  }
  dataNotes.push(
    posted.length === 0
      ? review
        ? "No plan items have been marked as posted in this app yet; the Instagram history covers what is already on the page."
        : "No posts have been marked as posted yet, so there is no posting history to balance against."
      : `Posting history: ${posted.length} post${posted.length === 1 ? "" : "s"} marked as posted in this app.`,
  );

  return {
    page: {
      handle: page.handle,
      niche: page.niche,
      audience: page.audience,
      voice: page.voice,
      language: page.language,
      captionLength: page.captionLength,
      themes: page.themes,
      avoid: page.avoid,
      timezone: page.timezone,
    },
    history: {
      postsMarkedPosted: posted.length,
      lastPosted: last ? when(last, page.timezone) : null,
      daysSinceLastPost: daysSince,
      recent: posted.slice(0, 10).map((item) => ({
        when: when(item, page.timezone),
        format: item.format,
        theme: themeOf.get(item.topicId) ?? "unknown",
        topic: item.topicTitle,
        mood: item.mood,
      })),
      formatCounts: count(posted.map((item) => item.format)),
      themeCounts: count(posted.map((item) => themeOf.get(item.topicId) ?? "unknown")),
    },
    alreadyScheduled: scheduled.map((item) => ({
      when: when(item, page.timezone),
      format: item.format,
      theme: themeOf.get(item.topicId) ?? "unknown",
      topic: item.topicTitle,
    })),
    instagram: review
      ? {
          ...review,
          topPosts: review.topPosts.map(({ permalink: _permalink, ...post }) => post),
          recent: review.recent.map(({ permalink: _permalink, ...post }) => post),
        }
      : null,
    performance: review?.engagement ?? null,
    dataNotes,
  };
}
