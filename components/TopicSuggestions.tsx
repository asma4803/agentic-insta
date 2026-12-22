"use client";

import { useState } from "react";

import type { Topic } from "@/types/agent";

interface TopicSuggestionsProps {
  topics: Topic[];
}

/** Topics the planner proposed for this plan. Keep one to let later plans use it. */
export function TopicSuggestions({ topics: initial }: TopicSuggestionsProps) {
  const [topics, setTopics] = useState(initial);
  const [error, setError] = useState<string | null>(null);

  async function decide(id: string, status: "kept" | "discarded") {
    setError(null);
    try {
      const response = await fetch(`/api/topics/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const data = (await response.json()) as { topic?: Topic; error?: string };
      if (!response.ok || !data.topic) throw new Error(data.error ?? "The topic could not be updated.");
      setTopics((current) =>
        status === "discarded" ? current.filter((topic) => topic.id !== id) : current.map((topic) => (topic.id === id ? data.topic! : topic)),
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The topic could not be updated.");
    }
  }

  if (topics.length === 0) return null;

  return (
    <section className="space-y-3 border border-[var(--line)] bg-[var(--surface)] px-5 py-5">
      <h3 className="text-sm font-medium tracking-wide text-[var(--ink)]">New topics from this plan</h3>
      <p className="text-sm text-[var(--muted)]">
        The planner wrote these for photos no topic covered. Keep one to let later plans use it; items in this plan use it either way.
      </p>
      {error ? <p role="alert" className="text-sm text-[var(--error-ink)]">{error}</p> : null}
      <ul className="space-y-4">
        {topics.map((topic) => (
          <li key={topic.id} className="space-y-1 border-t border-[var(--line)] pt-3 text-sm leading-relaxed">
            <p className="font-medium text-[var(--ink)]">
              {topic.title} <span className="font-normal text-[var(--muted)]">· {topic.theme} · {topic.moods.join(", ")}</span>
            </p>
            <p className="text-[var(--ink-soft)]">{topic.idea}</p>
            {topic.reason ? <p className="text-[var(--muted)]">Why: {topic.reason}</p> : null}
            {topic.status === "kept" ? (
              <p className="text-[var(--muted)]">Kept for later plans.</p>
            ) : (
              <div className="flex gap-3 pt-1">
                <button type="button" onClick={() => void decide(topic.id, "kept")} className="rounded-sm border border-[var(--ink)] px-3 py-1 text-[var(--ink)] transition hover:bg-[var(--ink)] hover:text-[var(--paper)]">
                  Keep topic
                </button>
                <button type="button" onClick={() => void decide(topic.id, "discarded")} className="rounded-sm border border-[var(--line)] px-3 py-1 text-[var(--ink-soft)] transition hover:border-[var(--ink)]">
                  Discard
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
