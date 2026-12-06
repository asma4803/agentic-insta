import { describe, expect, it } from "vitest";

import { AIProviderError } from "@/lib/ai/provider";
import type { PlannedItem } from "@/lib/planner/agent";
import { writeCopyForItems } from "@/lib/workflows/createPlan";
import type { PlanSettings } from "@/types/plan";

import { page, photo, scriptedProvider, topics } from "./fixtures";

const photos = [photo("p1", "quiet-morning"), photo("p2", "city-walk"), photo("p3", "quiet-morning")];
const settings: PlanSettings = { startDate: "2026-12-07", weeks: 1, postsPerWeek: 3, formats: ["single"], style: "Minimal", note: "" };

const planned: PlannedItem[] = photos.map((entry, index) => ({
  ref: `item-${index + 1}`,
  slot: { id: `2026-12-0${7 + index * 2}T19:00`, at: `2026-12-0${7 + index * 2}T14:00:00.000Z`, day: `2026-12-0${7 + index * 2}`, label: "" },
  format: "single",
  photoIds: [entry.id],
  topic: topics[index === 1 ? 1 : 0]!,
  mood: "reflective",
  reasoning: "A reason long enough to count.",
  confidence: "medium",
}));

const json = (caption: string, id: string) =>
  JSON.stringify({ caption, hashtags: ["#light", "#quiet"], slides: [{ imageId: id, text: "A plain description." }] });

const context = { page, settings, photosById: new Map(photos.map((entry) => [entry.id, entry])) };

describe("writeCopyForItems", () => {
  it("keeps the plan when one item's copy fails", async () => {
    const { provider } = scriptedProvider({
      texts: [json("Soft light on the sill.", "p1"), new AIProviderError("The AI service is rate-limiting requests.", "rate_limit"), json("Steam over the cup.", "p3")],
    });
    const items = await writeCopyForItems(provider, planned, context, () => {});
    expect(items).toHaveLength(3);
    expect(items[0]!.copy.caption).toBe("Soft light on the sill.");
    expect(items[1]!.copy.caption).toBe("");
    expect(items[1]!.copy.issues[0]).toContain("Copy could not be written: The AI service is rate-limiting");
    expect(items[1]!.imageIds).toEqual(["p2"]);
    expect(items[2]!.copy.caption).toBe("Steam over the cup.");
  });

  it("stops on a missing key, which would fail every item", async () => {
    const { provider } = scriptedProvider({ texts: [new AIProviderError("No AI API key configured.", "missing_key")] });
    await expect(writeCopyForItems(provider, planned, context, () => {})).rejects.toMatchObject({ kind: "missing_key" });
  });
});
