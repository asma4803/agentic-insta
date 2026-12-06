import { describe, expect, it } from "vitest";

import { applyHashtagPolicy, checkCopy, writeItemCopy, type CaptionRequest } from "@/lib/planner/captions";
import type { ItemCopy } from "@/types/plan";

import { page, photo, scriptedProvider, topics } from "./fixtures";

const request: CaptionRequest = {
  page,
  format: "single",
  topic: topics[0]!,
  mood: "reflective",
  style: "Minimal",
  photos: [photo("p1", "quiet-morning")],
  otherCaptions: ["Morning holds no demands."],
};

const copy = (overrides: Partial<ItemCopy> = {}): ItemCopy => ({
  caption: "Soft light on the sill.",
  hashtags: ["#morning", "#window", "#test_page"],
  slides: [{ imageId: "p1", text: "A window sill in morning light." }],
  issues: [],
  ...overrides,
});

describe("applyHashtagPolicy", () => {
  it("drops banned and duplicate tags, keeps the page's own tag, and caps at 6", () => {
    const tags = applyHashtagPolicy(["morning", "#Morning", "#followforfollow", "#a", "#b", "#c", "#d", "#e", "#f"], page);
    expect(tags).not.toContain("#followforfollow");
    expect(tags.filter((tag) => tag.toLowerCase() === "#morning")).toHaveLength(1);
    expect(tags.at(-1)).toBe("#test_page");
    expect(tags).toHaveLength(6);
  });
});

describe("checkCopy", () => {
  it("passes clean copy", () => {
    expect(checkCopy(copy(), request)).toEqual([]);
  });

  it("flags repeated openings, copied hooks, length, hashtags in text, clichés, and missing alt text", () => {
    expect(checkCopy(copy({ caption: "Morning holds no demands. Again." }), request)[0]).toContain("opens the same way");
    expect(checkCopy(copy({ caption: "Light comes first." }), request)[0]).toContain("copies a topic line");
    expect(checkCopy(copy({ caption: "word ".repeat(30) }), request)[0]).toContain("over 25 words");
    expect(checkCopy(copy({ caption: "Quiet #morning" }), request)[0]).toContain("Hashtags belong");
    expect(checkCopy(copy({ caption: "We capture the essence." }), request)[0]).toContain("cliché");
    expect(checkCopy(copy({ slides: [{ imageId: "p1", text: "" }] }), request)[0]).toContain("alt text");
  });
});

describe("writeItemCopy", () => {
  const valid = JSON.stringify({ caption: "Soft light on the sill.", hashtags: ["#morning", "#window"], slides: [{ imageId: "p1", text: "A window sill." }] });

  it("revises after an unreadable reply", async () => {
    const { provider } = scriptedProvider({ texts: ["not json at all", valid] });
    const result = await writeItemCopy(provider, request, () => {});
    expect(result.caption).toBe("Soft light on the sill.");
    expect(result.issues).toEqual([]);
  });

  it("returns placeholder copy with an issue when every attempt is unreadable", async () => {
    const { provider } = scriptedProvider({ texts: ["no", "still no", "never"] });
    const result = await writeItemCopy(provider, request, () => {});
    expect(result.caption).toBe("");
    expect(result.issues[0]).toContain("Regenerate copy");
  });
});
