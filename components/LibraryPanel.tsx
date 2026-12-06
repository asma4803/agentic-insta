"use client";

import { useCallback, useEffect, useState } from "react";

import type { IngestOutcome, IngestReport, LibraryStats } from "@/types/agent";

type LibraryState = LibraryStats & { libraryProblem: string | null };

interface LibraryPanelProps {
  /** Bumped by the parent when a draft is created or discarded, to refresh counts. */
  refreshKey: number;
  disabled?: boolean;
  onProblemChange: (problem: string | null) => void;
}

function outcomeLine(outcome: IngestOutcome): string {
  if (outcome.status === "ingested") {
    const notes = outcome.notes.length ? ` ${outcome.notes.join(" ")}` : "";
    return `${outcome.file} → added as ${outcome.imageId}.${notes}`;
  }
  if (outcome.status === "duplicate") {
    return `${outcome.file} → skipped. ${outcome.reason}`;
  }
  return `${outcome.file} → not added. ${outcome.reason}`;
}

export function LibraryPanel({ refreshKey, disabled, onProblemChange }: LibraryPanelProps) {
  const [stats, setStats] = useState<LibraryState | null>(null);
  const [ingesting, setIngesting] = useState(false);
  const [report, setReport] = useState<IngestReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const apply = useCallback(
    (next: LibraryState) => {
      setStats(next);
      onProblemChange(next.libraryProblem);
    },
    [onProblemChange],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch("/api/library");
        const data = (await response.json()) as LibraryState & { error?: string };
        if (cancelled) return;
        if (!response.ok) {
          setError(data.error ?? "The library could not be read.");
          return;
        }
        apply(data);
      } catch {
        if (!cancelled) setError("The library could not be read.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshKey, apply]);

  async function ingest() {
    setIngesting(true);
    setError(null);
    setReport(null);
    try {
      const response = await fetch("/api/library/ingest", { method: "POST" });
      const data = (await response.json()) as {
        error?: string;
        report?: IngestReport;
        stats?: LibraryState;
      };
      if (!response.ok || !data.report || !data.stats) {
        setError(data.error ?? "The inbox could not be ingested.");
        return;
      }
      setReport(data.report);
      apply(data.stats);
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setIngesting(false);
    }
  }

  const counts = stats?.images;

  return (
    <section className="space-y-4 border border-[var(--line)] bg-[var(--surface)] px-5 py-5">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="text-sm font-medium tracking-wide text-[var(--ink)]">Photo library</h2>
        {counts ? (
          <p className="text-sm text-[var(--muted)]">
            {counts.available} unused · {counts.locked} in drafts · {counts.posted} posted
            {counts.rejected ? ` · ${counts.rejected} rejected` : ""}
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <button
          type="button"
          onClick={() => void ingest()}
          disabled={disabled || ingesting || !stats || stats.inboxPending === 0}
          className="inline-flex items-center justify-center rounded-sm border border-[var(--ink)] px-5 py-2 text-sm font-medium tracking-wide text-[var(--ink)] transition hover:bg-[var(--ink)] hover:text-[var(--paper)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          {ingesting ? "Ingesting…" : "Ingest new photos"}
        </button>
        <p className="text-sm text-[var(--muted)]">
          {ingesting
            ? "Resizing, checking for duplicates, and describing each photo."
            : stats
              ? stats.inboxPending === 0
                ? "No new photos in content/inbox."
                : `${stats.inboxPending} new ${stats.inboxPending === 1 ? "photo" : "photos"} in content/inbox.`
              : null}
        </p>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-[var(--error-ink)]">
          {error}
        </p>
      ) : null}

      {report ? (
        <ul className="space-y-1 text-sm leading-relaxed text-[var(--ink-soft)]">
          {report.outcomes.length === 0 ? <li>Nothing new to add.</li> : null}
          {report.outcomes.map((outcome) => (
            <li key={outcome.file}>{outcomeLine(outcome)}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
