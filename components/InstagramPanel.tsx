"use client";

import { useEffect, useState } from "react";

import type { InstagramReview, InstagramSyncReport, ReviewGroup } from "@/types/agent";

interface InstagramPanelProps {
  disabled?: boolean;
  /** Called after a sync, which can mark library photos as posted. */
  onSynced: () => void;
}

interface ReviewState {
  connected: boolean;
  missing: string[];
  review: InstagramReview | null;
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function number(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** The strongest group with enough posts, or null when no group has enough. */
function best(groups: ReviewGroup[]): ReviewGroup | null {
  const usable = groups.filter((group) => group.enoughData);
  return usable.length < 2 ? null : usable.reduce((a, b) => (b.medianEngagement > a.medianEngagement ? b : a));
}

function GroupRow({ label, groups }: { label: string; groups: ReviewGroup[] }) {
  return (
    <div className="space-y-1">
      <p className="text-xs uppercase tracking-wider text-[var(--muted)]">{label}</p>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-[var(--ink-soft)]">
        {groups.map((group) => (
          <li key={group.name} className={group.enoughData ? "" : "opacity-55"} title={group.enoughData ? undefined : "Too few posts to compare"}>
            {group.name} <span className="text-[var(--ink)]">{number(group.medianEngagement)}</span>{" "}
            <span className="text-[var(--muted)]">({group.posts})</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function InstagramPanel({ disabled, onSynced }: InstagramPanelProps) {
  const [state, setState] = useState<ReviewState | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [report, setReport] = useState<InstagramSyncReport | null>(null);
  const [conflictNotes, setConflictNotes] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch("/api/instagram/review");
        const data = (await response.json()) as ReviewState & { error?: string };
        if (cancelled) return;
        if (!response.ok) setError(data.error ?? "The Instagram review could not be read.");
        else setState(data);
      } catch {
        if (!cancelled) setError("The Instagram review could not be read.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function sync() {
    setSyncing(true);
    setError(null);
    setReport(null);
    setConflictNotes([]);
    try {
      const response = await fetch("/api/instagram/sync", { method: "POST" });
      const data = (await response.json()) as {
        error?: string;
        report?: InstagramSyncReport;
        conflictNotes?: string[];
        review?: InstagramReview | null;
      };
      if (!response.ok || !data.report) {
        setError(data.error ?? "Instagram could not be synced.");
        return;
      }
      setReport(data.report);
      setConflictNotes(data.conflictNotes ?? []);
      setState((previous) => (previous ? { ...previous, review: data.review ?? null } : previous));
      onSynced();
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setSyncing(false);
    }
  }

  const review = state?.review ?? null;
  const engagement = review?.engagement;
  const bestFormat = engagement ? best(engagement.byFormat) : null;
  const bestTime = engagement ? best(engagement.byTimeOfDay) : null;

  return (
    <section className="space-y-4 border border-[var(--line)] bg-[var(--surface)] px-5 py-5">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="text-sm font-medium tracking-wide text-[var(--ink)]">Instagram page</h2>
        {review ? (
          <p className="text-sm text-[var(--muted)]">
            {review.totalPosts} posts · last synced {formatWhen(review.syncedAt)}
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <button
          type="button"
          onClick={() => void sync()}
          disabled={disabled || syncing || !state?.connected}
          className="inline-flex items-center justify-center rounded-sm border border-[var(--ink)] px-5 py-2 text-sm font-medium tracking-wide text-[var(--ink)] transition hover:bg-[var(--ink)] hover:text-[var(--paper)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          {syncing ? "Syncing…" : "Sync Instagram"}
        </button>
        <p className="text-sm text-[var(--muted)]">
          {syncing
            ? "Reading your posts and matching their photos to the library. The first sync takes a minute or two."
            : state && !state.connected
              ? state.missing.join(" ")
              : review
                ? "Sync again to refresh likes and comments and pick up new posts."
                : "Not synced yet. Plans don't use your posting history until you sync."}
        </p>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-[var(--error-ink)]">
          {error}
        </p>
      ) : null}

      {report ? (
        <div className="space-y-1 text-sm leading-relaxed text-[var(--ink-soft)]">
          <p>
            {report.posts} posts read ({report.newPosts} new
            {report.removedPosts ? `, ${report.removedPosts} removed` : ""}). {report.matchedPhotos} library{" "}
            {report.matchedPhotos === 1 ? "photo is" : "photos are"} already on Instagram
            {report.markedPosted.length ? `; ${report.markedPosted.length} newly marked as posted` : ""}.
            {report.unreadablePhotos ? ` ${report.unreadablePhotos} photos could not be downloaded; they are retried next sync.` : ""}
          </p>
          {conflictNotes.map((note) => (
            <p key={note} className="text-[var(--error-ink)]">
              {note}
            </p>
          ))}
        </div>
      ) : null}

      {review && engagement ? (
        <div className="space-y-4">
          <p className="text-sm leading-relaxed text-[var(--ink-soft)]">
            {review.cadence.perWeekLast12Weeks} posts a week over the last 12 weeks ({review.cadence.last30Days} in the last 30 days).
            {review.daysSinceLastPost !== null ? ` Last post ${review.daysSinceLastPost === 0 ? "today" : `${review.daysSinceLastPost} days ago`}.` : ""}
            {bestFormat ? ` ${bestFormat.name[0]!.toUpperCase()}${bestFormat.name.slice(1)}s get the most likes + comments (median ${number(bestFormat.medianEngagement)}).` : ""}
            {bestTime ? ` Best time of day: ${bestTime.name}.` : ""}
          </p>
          <p className="text-xs text-[var(--muted)]">
            Median likes + comments per post over the last {engagement.windowDays} days ({engagement.posts} posts); post count in
            brackets, faded groups have fewer than {engagement.minGroupSize}. Reach and saves need the insights permission.
          </p>
          <GroupRow label="By format" groups={engagement.byFormat} />
          <GroupRow label="By time of day" groups={engagement.byTimeOfDay} />
          <GroupRow label="By weekday" groups={engagement.byWeekday} />
          {review.topPosts.length ? (
            <div className="space-y-1">
              <p className="text-xs uppercase tracking-wider text-[var(--muted)]">Top posts</p>
              <ol className="space-y-1 text-sm text-[var(--ink-soft)]">
                {review.topPosts.map((post) => (
                  <li key={`${post.when}-${post.caption}`}>
                    {post.permalink ? (
                      <a href={post.permalink} target="_blank" rel="noreferrer" className="underline decoration-[var(--line)] underline-offset-2 hover:text-[var(--ink)]">
                        {post.when}
                      </a>
                    ) : (
                      post.when
                    )}{" "}
                    · {post.format} · {(post.likes ?? 0) + (post.comments ?? 0)} — {post.caption || "(no caption)"}
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
