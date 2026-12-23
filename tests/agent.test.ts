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
        { calls: [add(0, ["p1"], "morning")] },
        { calls: [add(1, ["p2"], "walk")] }, // next to day 0 while isolated days are free
        { calls: [add(2, ["p1"], "morning")] }, // p1 is already used
        { calls: [add(2, ["p3"], "walk")] }, // p3 is tagged quiet-morning: accepted with a note
        { calls: [{ name: "remove_item", args: { item: "item-2" } }] },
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
    expect(refusals).toHaveLength(2);
    expect(refusals[0]).toContain("day before or after another feed post");
    expect(refusals[1]).toContain("p1 is already used in this plan");
    expect(result.trace.some((step) => step.summary.includes('p3 is not tagged "city-walk"'))).toBe(true);
    expect(result.summary).toContain("Alternates");
    expect(result.proposedTopics).toEqual([]);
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

describe("briefing and topics", () => {
  const seriesInput: PlannerInput = {
    ...input,
    settings: { ...input.settings, note: "These are Harsinghar flowers that grow outside my house." },
    photos: [
      { ...photo("f1", "quiet-morning"), seriesId: "series-f1", capturedAt: "2026-10-16T09:39:48", tags: ["white flower", "hand"], strength: 8 },
      { ...photo("f2", "quiet-morning"), seriesId: "series-f1", capturedAt: "2026-10-16T09:40:10", tags: ["white flower"], strength: 6 },
      photo("p2", "city-walk"),
    ],
  };

  it("puts the profile, slots, topics, and photos grouped by series in the first message", async () => {
    const { provider, seen } = scriptedProvider({ turns: [] });
    await runPlanner(seriesInput, provider, () => {}).catch(() => {});
    const first = seen[0]!.find((message) => message.role === "user")!.content as string;
    expect(first).toContain("PAGE PROFILE");
    expect(first).toContain(`${addDays(start, 0)} `);
    expect(first).toContain("morning (theme quiet-morning");
    expect(first).toContain("Series series-f1: 2 photos taken 2026-10-16 09:39 to 09:40");
    expect(first).toContain("f1 | strength 8 | tags: white flower, hand");
    expect(first).toContain("Photos on their own:");
    const system = seen[0]!.find((message) => message.role === "system")!.content as string;
    expect(system).toContain("Harsinghar");
  });

  it("creates a topic from the note and uses it", async () => {
    const { provider } = scriptedProvider({
      turns: [
        { calls: [{ name: "propose_topic", args: { title: "Harsinghar", idea: "x", moods: [], reason: "" } }] },
        {
          calls: [
            {
              name: "propose_topic",
              args: {
                title: "Harsinghar by the door",
                idea: "The small white flowers that grow outside the house, in morning light.",
                theme: "Flowers & Garden",
                moods: ["reflective", "nonsense"],
                hooks: ["They fall before noon."],
                reason: "The note is about these flowers and no topic covers them.",
              },
            },
          ],
        },
        {
          calls: [
            {
              name: "add_item",
              args: { slot: slot(0), format: "carousel", photoIds: ["f1", "f2"], topicId: "note-harsinghar-by-the-door", mood: "reflective", reasoning, confidence: "medium" },
            },
          ],
        },
        { calls: [{ name: "propose_topic", args: { title: "Unused idea", idea: "A topic nobody uses in the end.", moods: ["casual"], reason: "Testing." } }] },
        { calls: [{ name: "finish", args: { summary: "One carousel of the flowers from the note." } }] },
        { calls: [{ name: "finish", args: { summary: "One carousel of the flowers from the note." } }] },
      ],
    });
    const result = await runPlanner({ ...seriesInput, takenTopicIds: new Set(["morning", "walk"]) }, provider, () => {});

    expect(result.trace[0]!.summary).toMatch(/^Not created\..*idea.*reason.*moods/);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.topic).toMatchObject({ id: "note-harsinghar-by-the-door", theme: "flowers-garden", source: "agent", moods: ["reflective"] });
    // Only topics that an item uses are kept with the plan.
    expect(result.proposedTopics.map((topic) => topic.id)).toEqual(["note-harsinghar-by-the-door"]);
  });

  it("drops a leaked reasoning channel from the conversation", async () => {
    const { provider, seen } = scriptedProvider({
      turns: [
        { content: "<|channel>thought I will think out loud here<channel|>Placing the first post.", calls: [add(0, ["p1"], "morning")] },
        { calls: [{ name: "finish", args: { summary: "One post." } }] },
        { calls: [{ name: "finish", args: { summary: "One post." } }] },
      ],
    });
    await runPlanner(input, provider, () => {});
    const assistant = seen[1]!.find((message) => message.role === "assistant")!;
    expect(assistant.content).toBe("Placing the first post.");
  });
  it("reports a shortfall that a fix created, even after an earlier check", async () => {
    const { provider } = scriptedProvider({
      turns: [
        { calls: [add(0, ["p1"], "morning"), add(2, ["p3"], "morning"), add(4, ["p2"], "walk")] },
        // Back to back with the same topic: warned once.
        { calls: [{ name: "finish", args: { summary: "Mornings and a walk." } }] },
        // The fix removes an item, the replacement is refused, and finish comes in the same turn.
        { calls: [{ name: "remove_item", args: { item: "item-2" } }, add(4, ["p1"], "morning"), { name: "finish", args: { summary: "Varied." } }] },
        { calls: [{ name: "finish", args: { summary: "Two posts: only two photos fit these topics." } }] },
      ],
    });
    const result = await runPlanner(input, provider, () => {});
    const checks = result.trace.filter((step) => step.summary.startsWith("Check before finishing")).map((step) => step.summary);
    expect(checks).toHaveLength(2);
    expect(checks[1]).toContain("The plan has 2 of 3 feed posts");
    expect(result.items).toHaveLength(2);
    expect(result.summary).toContain("only two photos");
  });
});
