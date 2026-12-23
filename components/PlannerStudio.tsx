"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { ActivityPanel } from "@/components/ActivityPanel";
import { GenerateButton } from "@/components/GenerateButton";
import { InstagramPanel } from "@/components/InstagramPanel";
import { LibraryPanel } from "@/components/LibraryPanel";
import { PlanItemCard } from "@/components/PlanItemCard";
import { RunsPanel } from "@/components/RunsPanel";
import { StyleSelector } from "@/components/StyleSelector";
import { TopicSuggestions } from "@/components/TopicSuggestions";
import type { CallEvent, CaptionStyle, PageSummary, Topic } from "@/types/agent";
import { PLAN_FORMATS, type Plan, type PlanFormat, type PlanItem } from "@/types/plan";

interface PlannerStudioProps {
  page: PageSummary;
  timeZone: string;
  defaultStartDate: string;
  initialLibraryProblem: string | null;
}

type StreamEvent = CallEvent | { type: "plan"; plan: Plan } | { type: "error"; message: string };

const FORMAT_LABEL: Record<PlanFormat, string> = {
  single: "Single",
  carousel: "Carousel",
  story: "Story",
  reel: "Reel",
};

const fieldLabel = "text-sm font-medium tracking-wide text-[var(--ink)]";
const inputClass =
  "rounded-sm border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)] outline-none transition focus:border-[var(--ink-soft)] disabled:opacity-50";

export function PlannerStudio({ page, timeZone, defaultStartDate, initialLibraryProblem }: PlannerStudioProps) {
  const [startDate, setStartDate] = useState(defaultStartDate);
  const [weeks, setWeeks] = useState(2);
  const [postsPerWeek, setPostsPerWeek] = useState(3);
  const [formats, setFormats] = useState<PlanFormat[]>([...PLAN_FORMATS]);
  const [style, setStyle] = useState<CaptionStyle>("Minimal");
  const [note, setNote] = useState("");
  const [instruction, setInstruction] = useState("");

  const [plan, setPlan] = useState<Plan | null>(null);
  const [approvedElsewhere, setApprovedElsewhere] = useState<PlanItem[]>([]);
  const [planTopics, setPlanTopics] = useState<Topic[]>([]);
  const [calls, setCalls] = useState<CallEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [libraryProblem, setLibraryProblem] = useState<string | null>(initialLibraryProblem);
  const [libraryRefresh, setLibraryRefresh] = useState(0);
  const refreshLibrary = useCallback(() => setLibraryRefresh((n) => n + 1), []);

  const loadLatest = useCallback(async () => {
    try {
      const response = await fetch("/api/plans/latest");
      if (!response.ok) return;
      const data = (await response.json()) as { plan: Plan | null; approvedElsewhere: PlanItem[]; topics?: Topic[] };
      setPlan(data.plan);
      setApprovedElsewhere(data.approvedElsewhere);
      setPlanTopics(data.topics ?? []);
    } catch {
      // The form still works; the plan shows after the next build.
    }
  }, []);

  useEffect(() => {
    void loadLatest();
  }, [loadLatest]);

  function applyCall(event: CallEvent) {
    setCalls((current) => {
      const index = current.findIndex((call) => call.id === event.id);
      if (index === -1) return [...current, event];
      const next = current.slice();
      next[index] = event;
      return next;
    });
  }

  function toggleFormat(format: PlanFormat) {
    setFormats((current) =>
      current.includes(format) ? current.filter((entry) => entry !== format) : [...current, format],
    );
  }

  function buildPlan() {
    return streamPlan("/api/plans", { startDate, weeks, postsPerWeek, formats, style, note });
  }

  async function revisePlan() {
    if (!plan) return;
    const done = await streamPlan(`/api/plans/${plan.id}/revise`, { instruction: instruction.trim() });
    if (done) setInstruction("");
  }

  /** Sends a plan request and follows its event stream. Returns true when a plan arrived. */
  async function streamPlan(url: string, body: unknown): Promise<boolean> {
    setLoading(true);
    setError(null);
    setCalls([]);
    let finished = false;
    let planned = false;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok || !response.body) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        setError(data.error ?? "Could not reach the server. Please try again.");
        return false;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split("\n\n");
        buffer = chunks.pop() ?? "";
        for (const chunk of chunks) {
          const line = chunk.split("\n").find((entry) => entry.startsWith("data: "));
          if (!line) continue;
          const event = JSON.parse(line.slice(6)) as StreamEvent;
          if (event.type === "call") applyCall(event);
          else if (event.type === "plan") {
            finished = true;
            planned = true;
            setPlan(event.plan);
          } else {
            finished = true;
            setError(event.message);
          }
        }
      }
      if (!finished) setError("The connection closed before the plan was ready. Please try again.");
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setLoading(false);
      refreshLibrary();
      void loadLatest();
    }
    return planned;
  }

  function replaceItem(next: PlanItem) {
    setPlan((current) =>
      current ? { ...current, items: current.items.map((item) => (item.id === next.id ? next : item)) } : current,
    );
    setApprovedElsewhere((current) => current.map((item) => (item.id === next.id ? next : item)));
  }

  const sortedItems = useMemo(
    () => [...(plan?.items ?? [])].sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt)),
    [plan],
  );
  const counts = useMemo(() => {
    const result = { proposed: 0, approved: 0, posted: 0, rejected: 0 };
    for (const item of plan?.items ?? []) result[item.status] += 1;
    return result;
  }, [plan]);

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col px-6 py-16 md:py-24">
      <header className="mb-14 space-y-4">
        <p className="text-xs font-medium uppercase tracking-[0.22em] text-[var(--muted)]">@{page.handle}</p>
        <h1 className="max-w-xl font-[family-name:var(--font-display)] text-4xl leading-tight tracking-[-0.03em] text-[var(--ink)] md:text-5xl">
          Content planner
        </h1>
        <p className="max-w-lg text-base leading-relaxed text-[var(--muted)]">
          The planner picks from your unused photos and your topics, proposes when and how to post each one, and
          writes the copy. Nothing is published: you review every item.
        </p>
      </header>

      <div className="space-y-10">
        <InstagramPanel disabled={loading} onSynced={refreshLibrary} />
        <LibraryPanel refreshKey={libraryRefresh} disabled={loading} onProblemChange={setLibraryProblem} />

        <section className="space-y-6">
          <div className="flex flex-wrap gap-6">
            <label className="space-y-2">
              <span className={`block ${fieldLabel}`}>Start</span>
              <input type="date" value={startDate} onChange={(event) => setStartDate(event.target.value)} disabled={loading} className={inputClass} />
            </label>
            <label className="space-y-2">
              <span className={`block ${fieldLabel}`}>Weeks</span>
              <select value={weeks} onChange={(event) => setWeeks(Number(event.target.value))} disabled={loading} className={inputClass}>
                {[1, 2, 3, 4].map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
            </label>
            <label className="space-y-2">
              <span className={`block ${fieldLabel}`}>Feed posts per week</span>
              <select value={postsPerWeek} onChange={(event) => setPostsPerWeek(Number(event.target.value))} disabled={loading} className={inputClass}>
                {[1, 2, 3, 4, 5, 6, 7].map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
            </label>
          </div>

          <fieldset className="space-y-2">
            <legend className={fieldLabel}>Formats the planner may use</legend>
            <div className="flex flex-wrap gap-4 pt-1">
              {PLAN_FORMATS.map((format) => (
                <label key={format} className="flex items-center gap-2 text-sm text-[var(--ink-soft)]">
                  <input type="checkbox" checked={formats.includes(format)} onChange={() => toggleFormat(format)} disabled={loading} />
                  {FORMAT_LABEL[format]}
                </label>
              ))}
            </div>
          </fieldset>

          <StyleSelector value={style} onChange={setStyle} disabled={loading} />

          <div className="space-y-2">
            <label htmlFor="plan-note" className={fieldLabel}>
              Anything to keep in mind (optional)
            </label>
            <textarea
              id="plan-note"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="e.g. Start with the city photos; keep the friendship one for the weekend."
              rows={2}
              maxLength={500}
              disabled={loading}
              className={`w-full resize-y ${inputClass}`}
            />
          </div>

          {error ? (
            <div role="alert" className="border border-[var(--error-line)] bg-[var(--error-surface)] px-4 py-3 text-sm text-[var(--error-ink)]">
              {error}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-4">
            <GenerateButton
              loading={loading}
              disabled={Boolean(libraryProblem) || formats.length === 0}
              label={plan ? "Make a new plan" : "Make a plan"}
              onClick={() => void buildPlan()}
            />
            <p className="max-w-md text-sm text-[var(--muted)]">
              {loading
                ? "Reviewing your page, photos, and topics…"
                : libraryProblem
                  ? libraryProblem
                  : plan
                    ? "A new plan replaces the proposed items below. Approved and posted items are kept."
                    : null}
            </p>
          </div>
        </section>
      </div>

      {calls.length > 0 ? (
        <details className="mt-12" open={loading}>
          <summary className="cursor-pointer text-sm text-[var(--muted)]">Agent activity ({calls.length} steps)</summary>
          <div className="mt-4">
            <ActivityPanel calls={calls} />
          </div>
        </details>
      ) : null}

      <RunsPanel refreshKey={libraryRefresh} />

      {plan ? (
        <section className="mt-16 space-y-8">
          <div className="space-y-3">
            <h2 className="font-[family-name:var(--font-display)] text-2xl text-[var(--ink)]">Your plan</h2>
            <p className="text-sm text-[var(--muted)]">
              {sortedItems.length} items · {counts.proposed} proposed · {counts.approved} approved · {counts.posted} posted
              {counts.rejected ? ` · ${counts.rejected} rejected` : ""} · times in {plan.timezone}
            </p>
            <p className="max-w-2xl text-base leading-relaxed text-[var(--ink-soft)]">{plan.summary}</p>
            {plan.dataNotes.length > 0 ? (
              <ul className="max-w-2xl space-y-1 text-sm leading-relaxed text-[var(--muted)]">
                {plan.dataNotes.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : null}
          </div>

          {counts.proposed > 0 ? (
            <form
              className="max-w-2xl space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                void revisePlan();
              }}
            >
              <label htmlFor="revise-instruction" className={fieldLabel}>
                Revise this plan
              </label>
              <div className="flex flex-wrap gap-3">
                <input
                  id="revise-instruction"
                  className={`${inputClass} min-w-0 flex-1`}
                  value={instruction}
                  maxLength={500}
                  disabled={loading}
                  placeholder="e.g. swap Friday for a carousel, fewer coffee posts"
                  onChange={(event) => setInstruction(event.target.value)}
                />
                <button
                  type="submit"
                  disabled={loading || instruction.trim().length < 3}
                  className="rounded-sm border border-[var(--ink)] px-4 py-2 text-sm text-[var(--ink)] transition hover:bg-[var(--ink)] hover:text-[var(--paper)] disabled:opacity-40"
                >
                  {loading ? "Revising…" : "Revise"}
                </button>
              </div>
              <p className="text-xs text-[var(--muted)]">
                Changes only the proposed items. Items you leave alone keep their captions.
              </p>
            </form>
          ) : null}

          <TopicSuggestions key={`${plan.id}:${planTopics.map((topic) => topic.id).join(",")}`} topics={planTopics} />

          {sortedItems.map((item) => (
            <PlanItemCard key={item.id} item={item} timeZone={plan.timezone} onChange={replaceItem} onPhotosChanged={refreshLibrary} />
          ))}
        </section>
      ) : null}

      {approvedElsewhere.length > 0 ? (
        <section className="mt-16 space-y-6">
          <h2 className="font-[family-name:var(--font-display)] text-2xl text-[var(--ink)]">Approved from earlier plans</h2>
          {approvedElsewhere.map((item) => (
            <PlanItemCard key={item.id} item={item} timeZone={timeZone} onChange={replaceItem} onPhotosChanged={refreshLibrary} />
          ))}
        </section>
      ) : null}
    </main>
  );
}
