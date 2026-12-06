import { connection } from "next/server";

import { PlannerStudio } from "@/components/PlannerStudio";
import { loadInstagramPage, loadPageSummary } from "@/lib/library/content";
import { addDays, localDay } from "@/lib/planner/schedule";
import { AgentError } from "@/types/agent";

export default async function HomePage() {
  // Library state lives in SQLite (a synchronous driver): read it per request, never at build time.
  await connection();
  try {
    const { page, libraryProblem } = loadPageSummary();
    const { timezone } = loadInstagramPage();
    return (
      <PlannerStudio
        page={page}
        timeZone={timezone}
        defaultStartDate={addDays(localDay(new Date(), timezone), 1)}
        initialLibraryProblem={libraryProblem}
      />
    );
  } catch (error) {
    const message =
      error instanceof AgentError ? error.message : "The Instagram page is not configured.";

    return (
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col px-6 py-16">
        <h1 className="font-[family-name:var(--font-display)] text-4xl text-[var(--ink)]">
          Page not ready
        </h1>
        <p className="mt-4 max-w-lg text-base leading-relaxed text-[var(--muted)]">{message}</p>
      </main>
    );
  }
}
