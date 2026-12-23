import { describe, expect, it } from "vitest";

import { runPlanner, type PlannerInput } from "@/lib/planner/agent";
import { buildReviewPrompt, readReview } from "@/lib/planner/critic";
import type { PageProfile } from "@/lib/planner/pageProfile";
import { addDays, localDay } from "@/lib/planner/schedule";

import { page, photo, scriptedProvider, topics } from "./fixtures";

const start = addDays(localDay(new Date(), page.timezone), 1);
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
  settings: { startDate: start, weeks: 1, postsPerWeek: 1, formats: ["single"], style: "Minimal", note: "" },
  topics,
  photos: [photo("p1", "quiet-morning"), photo("p2", "quiet-morning")],
  approved: [],
  preferences: "Never use blurry photos.",
};

const add = (id: string) => ({ name: "add_item", args: { slot: `${start}T19:00`, format: "single", photoIds: [id], topicId: "morning", mood: "reflective", reasoning: "The clearest frame of the morning light.", confidence: "high" } });
const finish = { name: "finish", args: { summary: "One calm morning post." } };

describe("critic", () => {
  it("sends a low score's notes back once; the planner fixes the plan and finishes", async () => {
    const { provider, seen, textInputs } = scriptedProvider({
      turns: [{ calls: [add("p1"), finish] }, { calls: [{ name: "remove_item", args: { item: "item-1" } }, add("p2"), finish] }],
      texts: [JSON.stringify({ score: 4, notes: ["item-1 uses p1; p2 is the stronger frame."] })],
    });
    const result = await runPlanner(input, provider, () => {});

    expect(result.items.map((item) => item.photoIds[0])).toEqual(["p2"]);
    expect(result.review).toEqual({ score: 4, notes: ["item-1 uses p1; p2 is the stronger frame."] });
    expect(textInputs).toHaveLength(1); // reviewed once, not again after the fix
    expect(textInputs[0]!.prompt).toContain("Never use blurry photos.");
    const feedback = seen[1]!.at(-1)!;
    expect(feedback.role).toBe("user");
    expect(String(feedback.content)).toContain("scored this plan 4/10");
    expect(result.trace.some((step) => step.tool === "review" && step.summary.startsWith("Critic score 4/10"))).toBe(true);
  });

  it("accepts a good plan as it is", async () => {
    const { provider, seen } = scriptedProvider({ turns: [{ calls: [add("p1"), finish] }], texts: [JSON.stringify({ score: 8, notes: [] })] });
    const result = await runPlanner(input, provider, () => {});
    expect(result.review?.score).toBe(8);
    expect(seen).toHaveLength(1);
  });

  it("keeps the plan when the review cannot be made", async () => {
    const { provider } = scriptedProvider({ turns: [{ calls: [add("p1"), finish] }], texts: ["not json"] });
    const result = await runPlanner(input, provider, () => {});
    expect(result.items).toHaveLength(1);
    expect(result.review).toBeNull();
  });

  it("validates the review and describes each item's photos", () => {
    expect(() => readReview({ score: 12 })).toThrow();
    expect(readReview({ score: 6.6, notes: ["a", "", 3, "b", "c", "d", "e"] })).toEqual({ score: 7, notes: ["a", "b", "c", "d"] });
    const prompt = buildReviewPrompt({ page, items: [], photos: [], unusedPhotos: 3 });
    expect(prompt).toContain("3 other photos were free");
  });
});
