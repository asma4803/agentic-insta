import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { describe, expect, it } from "vitest";

import type { PlannedItem, PlannerInput } from "@/lib/planner/agent";
import type { PageProfile } from "@/lib/planner/pageProfile";
import { addDays, localDay } from "@/lib/planner/schedule";
import type { ItemCopy } from "@/types/plan";

import { page, photo, scriptedProvider, topics } from "./fixtures";

process.env.APP_DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), "planner-revise-")), "test.db");
const { runPlanner } = await import("@/lib/planner/agent");
const { copyKey, revisePlan, writeCopyForItems } = await import("@/lib/workflows/createPlan");

const start = addDays(localDay(new Date(), page.timezone), 1);
const slotId = (offset: number) => `${addDays(start, offset)}T19:00`;
const reasoning = "These photos share soft window light and fit the topic well.";
const photos = [photo("p1", "quiet-morning"), photo("p2", "city-walk"), photo("p3", "quiet-morning")];

const profile = {
  page: { ...page },
  history: { postsMarkedPosted: 0, lastPosted: null, daysSinceLastPost: null, recent: [], formatCounts: {}, themeCounts: {} },
  alreadyScheduled: [],
  instagram: null,
  performance: null,
  dataNotes: [],
} as unknown as PageProfile;

function current(ref: string, offset: number, photoId: string, topicIndex: number): PlannedItem {
  const day = addDays(start, offset);
  return {
    ref,
    slot: { id: slotId(offset), at: `${day}T14:00:00.000Z`, day, label: "" },
    format: "single",
    photoIds: [photoId],
    topic: topics[topicIndex]!,
    mood: "reflective",
    reasoning,
    confidence: "medium",
  };
}

const currentItems = [current("item-1", 0, "p1", 0), current("item-2", 2, "p2", 1)];

const input: PlannerInput = {
  page,
  profile,
  settings: { startDate: start, weeks: 1, postsPerWeek: 2, formats: ["single"], style: "Minimal", note: "" },
  topics,
  photos,
  approved: [],
  revision: { instruction: "swap the walk for another morning", items: currentItems, dropped: [] },
};

describe("revising a plan", () => {
  it("starts from the current items and changes only what the instruction asks", async () => {
    const { provider, seen } = scriptedProvider({
      turns: [
        { calls: [{ name: "remove_item", args: { item: "item-2" } }] },
        {
          calls: [
            {
              name: "add_item",
              args: { slot: slotId(2), format: "single", photoIds: ["p3"], topicId: "morning", mood: "reflective", reasoning, confidence: "medium" },
            },
          ],
        },
        { calls: [{ name: "finish", args: { summary: "Swapped the walk on day three for a second morning." } }] },
        // Two mornings back to back is what was asked for: the check's warning is answered.
        { calls: [{ name: "finish", args: { summary: "Swapped the walk for a second morning, as asked." } }] },
      ],
    });
    const purposes: string[] = [];
    const result = await runPlanner(input, provider, (event) => purposes.push(event.purpose));
    // The photographer said what to change: no reviewer pass that could change the rest.
    expect(purposes).not.toContain("Review the plan");
    expect(result.review).toBeNull();
    expect(result.summary).toContain("as asked");

    const briefing = seen[0]!.map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
    expect(briefing).toContain('Revise my current plan. I ask: "swap the walk for another morning"');
    expect(briefing).toContain("CURRENT PLAN");
    // The untouched item keeps its ref, so its caption is kept; the new one gets a fresh ref.
    expect(result.items.map((item) => [item.ref, item.photoIds[0]])).toEqual([
      ["item-1", "p1"],
      ["item-3", "p3"],
    ]);
  });

  it("keeps the copy of unchanged items, even moved to another day, and writes copy only for new ones", async () => {
    const kept: ItemCopy = {
      caption: "The caption the photographer already liked.",
      hashtags: ["#light"],
      slides: [{ imageId: "p1", text: "Window light." }],
      issues: [],
    } as unknown as ItemCopy;
    const fresh = JSON.stringify({ caption: "Steam over the cup.", hashtags: ["#light", "#quiet"], slides: [{ imageId: "p3", text: "A cup." }] });
    const { provider, textInputs } = scriptedProvider({ texts: [fresh] });
    const items = await writeCopyForItems(
      provider,
      // item-1 was removed and added again on another day: a new ref, the same photos and topic.
      [current("item-4", 4, "p1", 0), current("item-3", 2, "p3", 0)],
      {
        page,
        settings: input.settings,
        photosById: new Map(photos.map((entry) => [entry.id, entry])),
        keepCopy: new Map([[copyKey("single", topics[0]!.id, ["p1"]), kept]]),
      },
      () => {},
    );
    expect(textInputs).toHaveLength(1);
    expect(items[0]!.copy).toBe(kept);
    expect(items[1]!.copy.caption).toBe("Steam over the cup.");
  });

  it("refuses an empty instruction and a plan that does not exist", async () => {
    await expect(revisePlan("plan-x", "  ", () => {})).rejects.toMatchObject({ status: 400 });
    await expect(revisePlan("plan-x", "fewer coffee posts", () => {})).rejects.toMatchObject({ status: 404 });
  });
});
