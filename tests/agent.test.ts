import { describe, expect, it } from "vitest";

import { AIProviderError } from "@/lib/ai/provider";
import { runPlanner, type PlannerInput } from "@/lib/planner/agent";
import type { PageProfile } from "@/lib/planner/pageProfile";
import { addDays, localDay } from "@/lib/planner/schedule";
import { AgentError } from "@/types/agent";

import { page, photo, scriptedProvider, topics } from "./fixtures";

const start = addDays(localDay(new Date(), page.timezone), 1);
const slot = (offset: number) => `${addDays(start, offset)}T19:00`;
const reasoning = "These photos share soft window light and fit the topic well.";

const profile = {
  page: { ...page },
  history: { postsMarkedPosted: 0, lastPosted: null, daysSinceLastPost: null, recent: [], formatCounts: {}, themeCounts: {} },
  alreadyScheduled: [],
  instagram: null,
  performance: null,
  dataNotes: [],
} as unknown as PageProfile;

const input: PlannerInput = {
  page,
  profile,
  settings: { startDate: start, weeks: 1, postsPerWeek: 3, formats: ["single", "carousel"], style: "Minimal", note: "" },
  topics,
  photos: [photo("p1", "quiet-morning"), photo("p2", "city-walk"), photo("p3", "quiet-morning")],
  approved: [],
};

const add = (offset: number, photoIds: string[], topicId: string) => ({
  name: "add_item",
  args: { slot: slot(offset), format: "single", photoIds, topicId, mood: "reflective", reasoning, confidence: "high" },
});

describe("runPlanner", () => {
  it("enforces the rules in code and accepts a valid plan", async () => {
    const { provider } = scriptedProvider({
      turns: [
        { calls: [{ name: "get_page_profile" }, { name: "list_posting_slots" }] },
        { calls: [add(0, ["p1"], "morning")] },
        { calls: [add(1, ["p2"], "walk")] }, // next to day 0 while isolated days are free
        { calls: [add(2, ["p1"], "morning")] }, // p1 is already used
        { calls: [add(2, ["p3"], "walk")] }, // p3 is not a city-walk photo
        { calls: [add(2, ["p2"], "walk")] },
        { calls: [add(4, ["p3"], "morning")] },
        { calls: [{ name: "finish", args: { summary: "Alternates mornings and walks, spaced across the week." } }] },
      ],
    });
    const events: string[] = [];
    const result = await runPlanner(input, provider, (event) => events.push(event.purpose));

    expect(result.items.map((item) => [item.slot.id, item.photoIds[0], item.topic.id])).toEqual([
      [slot(0), "p1", "morning"],
      [slot(2), "p2", "walk"],
      [slot(4), "p3", "morning"],
    ]);
    // No photo is used twice.
    expect(new Set(result.items.flatMap((item) => item.photoIds)).size).toBe(3);
    // Likes and comments alone never justify high confidence.
    expect(result.items.every((item) => item.confidence === "medium")).toBe(true);

    const refusals = result.trace.filter((step) => step.summary.startsWith("Not added")).map((step) => step.summary);
    expect(refusals).toHaveLength(3);
    expect(refusals[0]).toContain("day before or after another feed post");
    expect(refusals[1]).toContain("p1 is already used in this plan");
    expect(refusals[2]).toContain('does not have the topic\'s theme "city-walk"');
    expect(result.summary).toContain("Alternates");
    expect(events).toContain("Tool: add_item");
  });

  it("refuses a second feed post on a day and a slot outside the window", async () => {
    const { provider } = scriptedProvider({
      turns: [
        { calls: [add(0, ["p1"], "morning")] },
        { calls: [add(0, ["p3"], "morning")] },
        { calls: [{ name: "add_item", args: { ...add(30, ["p2"], "walk").args } }] },
        { calls: [{ name: "finish", args: { summary: "Only one post fits what is left." } }] },
        { calls: [{ name: "finish", args: { summary: "Only one post fits what is left." } }] },
      ],
    });
    const result = await runPlanner(input, provider, () => {});
    const refusals = result.trace.filter((step) => step.summary.startsWith("Not added")).map((step) => step.summary);
    expect(refusals[0]).toMatch(/already taken|already has a feed post/);
    expect(refusals[1]).toContain("slot must be an id from list_posting_slots");
    // The shortfall is reported once, then accepted.
    expect(result.trace.some((step) => step.summary.startsWith("Check before finishing"))).toBe(true);
    expect(result.items).toHaveLength(1);
  });

  it("keeps the items placed so far when the model keeps failing", async () => {
    const flaky = () => new AIProviderError("server error", "provider");
    const { provider } = scriptedProvider({ turns: [{ calls: [add(0, ["p1"], "morning")] }, flaky(), flaky(), flaky()] });
    const result = await runPlanner(input, provider, () => {});
    expect(result.items).toHaveLength(1);
    expect(result.trace.at(-1)?.tool).toBe("stop");
  });

  it("fails clearly when nothing was planned", async () => {
    const flaky = () => new AIProviderError("server error", "provider");
    const { provider } = scriptedProvider({ turns: [flaky(), flaky(), flaky()] });
    await expect(runPlanner(input, provider, () => {})).rejects.toBeInstanceOf(AgentError);
  });

  it("stops at once on a missing key", async () => {
    const { provider } = scriptedProvider({ turns: [new AIProviderError("no key", "missing_key")] });
    await expect(runPlanner(input, provider, () => {})).rejects.toMatchObject({ kind: "missing_key" });
  });
});
