"use client";

import { useCallback, useEffect, useState } from "react";

import type { RunDetail, RunSummary } from "@/lib/runs/store";

interface RunsPanelProps {
  /** Changes after a plan, ingest, or copy rewrite, so the list reloads. */
  refreshKey: number;
}

const KIND_LABEL: Record<RunSummary["kind"], string> = {
  plan: "Plan",
  ingest: "Ingest",
  retag: "Retag library",
  copy: "Regenerate copy",
};

function formatDuration(ms: number | null): string {
  if (ms === null) return "running";
  if (ms >= 60_000) return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms} ms`;
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function runFacts(run: RunSummary): string {
  return [
    `${run.modelCalls} model call${run.modelCalls === 1 ? "" : "s"}`,
    run.toolCalls ? `${run.toolCalls} tool step${run.toolCalls === 1 ? "" : "s"}` : "",
    run.totalTokens ? `${run.totalTokens.toLocaleString()} tokens` : "",
    run.retries ? `${run.retries} retr${run.retries === 1 ? "y" : "ies"}` : "",
    run.failedCalls ? `${run.failedCalls} failed` : "",
    formatDuration(run.durationMs),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function RunsPanel({ refreshKey }: RunsPanelProps) {
  const [open, setOpen] = useState(false);
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [selected, setSelected] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/runs?limit=20");
      const data = (await response.json()) as { runs?: RunSummary[]; error?: string };
      if (!response.ok || !data.runs) throw new Error(data.error ?? "The run log could not be read.");
      setRuns(data.runs);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The run log could not be read.");
    }
  }, []);

  useEffect(() => {
    if (open) void load();
  }, [open, refreshKey, load]);

  async function select(id: string) {
    if (selected?.id === id) {
      setSelected(null);
      return;
    }
    try {
      const response = await fetch(`/api/runs/${encodeURIComponent(id)}`);
      const data = (await response.json()) as { run?: RunDetail; error?: string };
      if (!response.ok || !data.run) throw new Error(data.error ?? "The run could not be read.");
      setSelected(data.run);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The run could not be read.");
    }
  }

  return (
    <details className="mt-12" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm text-[var(--muted)]">Run history</summary>
      <section className="mt-4 space-y-4 text-sm leading-relaxed">
        {error ? <p className="text-[var(--error-ink)]">{error}</p> : null}
        {runs && runs.length === 0 ? <p className="text-[var(--muted)]">No runs yet.</p> : null}
        <ol className="space-y-3">
          {(runs ?? []).map((run) => (
            <li key={run.id} className="border-t border-[var(--line)] pt-3">
              <button
                type="button"
                onClick={() => void select(run.id)}
                aria-expanded={selected?.id === run.id}
                className="w-full text-left"
              >
                <span className="flex flex-wrap items-baseline justify-between gap-3">
                  <span className="font-medium text-[var(--ink)]">
                    {KIND_LABEL[run.kind]} <span className="font-normal text-[var(--ink-soft)]">· {run.label}</span>
                  </span>
                  <span className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">{run.status}</span>
                </span>
                <span className="block text-[var(--muted)]">
                  {formatWhen(run.startedAt)} · {runFacts(run)}
                </span>
                {run.error ? <span className="block text-[var(--error-ink)]">{run.error}</span> : null}
              </button>

              {selected?.id === run.id ? (
                <ol className="mt-3 space-y-3 border-l border-[var(--line)] pl-4">
                  {selected.calls.map((call) => (
                    <li key={call.id} className="space-y-1">
                      <p className="flex flex-wrap items-baseline justify-between gap-3">
                        <span className="font-medium text-[var(--ink)]">
                          <span className="mr-2 text-[var(--muted)]">{call.seq}.</span>
                          {call.purpose}
                        </span>
                        <span className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">{call.status}</span>
                      </p>
                      <p className="text-[var(--ink-soft)]">
                        {call.model === "local" ? "Local step" : call.model}
                        {call.durationMs !== null ? ` · ${formatDuration(call.durationMs)}` : ""}
                        {call.usage ? ` · ${call.usage.promptTokens} in / ${call.usage.completionTokens} out` : ""}
                        {call.detail?.attempts && call.detail.attempts > 1 ? ` · ${call.detail.attempts} attempts` : ""}
                      </p>
                      <p className="text-[var(--muted)]">In: {call.inputSummary}</p>
                      {call.outputSummary ? <p className="text-[var(--ink-soft)]">Out: {call.outputSummary}</p> : null}
                      {call.detail ? (
                        <details>
                          <summary className="cursor-pointer text-[var(--muted)]">Request and response</summary>
                          <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words bg-[var(--paper)] p-3 text-xs text-[var(--ink-soft)]">
                            {JSON.stringify(call.detail, null, 2)}
                          </pre>
                        </details>
                      ) : null}
                    </li>
                  ))}
                </ol>
              ) : null}
            </li>
          ))}
        </ol>
      </section>
    </details>
  );
}
