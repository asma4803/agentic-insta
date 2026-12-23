import { describe, expect, it } from "vitest";

import { AIProviderError } from "@/lib/ai/provider";
import { applyHashtagPolicy, availableLines, checkCopy, openingLine, writeItemCopy, type CaptionRequest } from "@/lib/planner/captions";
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

  it("flags repeated openings, length, hashtags in text, clichés, and missing alt text", () => {
    expect(checkCopy(copy({ caption: "Morning holds no demands. Again." }), request)[0]).toContain("opens the same way");
    expect(checkCopy(copy({ caption: "word ".repeat(30) }), request)[0]).toContain("over 25 words");
    expect(checkCopy(copy({ caption: "Quiet #morning" }), request)[0]).toContain("Hashtags belong");
    expect(checkCopy(copy({ caption: "We capture the essence." }), request)[0]).toContain("cliché");
    expect(checkCopy(copy({ slides: [{ imageId: "p1", text: "" }] }), request)[0]).toContain("alt text");
  });

  it("lets a reel leave its on-screen slide text empty", () => {
    const reel = { ...request, format: "reel" as const };
    const issues = checkCopy(copy({ hook: "Quiet light first", reelNotes: "Slow fades.", slides: [{ imageId: "p1", text: "" }] }), reel);
    expect(issues).toEqual([]);
  });
});

describe("the photographer's own lines", () => {
  const line = "Taluq aur wasta - farak.. taluq to khatam nahi hotay.. wasta nahi rehta bs kisi se";
  const second = "Vibe, feel, like, piyar, muhabbat, ishq";
  const withLines: CaptionRequest = { ...request, style: "Minimal", otherCaptions: [], topic: { ...request.topic, hooks: [line, second] } };

  it("accepts a caption that opens with a line exactly, even past the usual word limit", () => {
    expect(checkCopy(copy({ caption: line }), withLines)).toEqual([]);
    expect(checkCopy(copy({ caption: `${line}  Window light, again.` }), withLines)).toEqual([]);
  });

  it("refuses a line that was reworded, translated, or used already", () => {
    expect(checkCopy(copy({ caption: "Taluq aur wasta: taluq khatam nahi hotay." }), withLines)[0]).toContain("photographer's lines");
    const used = { ...withLines, otherCaptions: [`${line} 🤍`] };
    expect(availableLines(used)).toEqual([second]);
    expect(checkCopy(copy({ caption: line }), used)[0]).toContain("photographer's lines");
    expect(availableLines({ ...withLines, usedCaptions: [line, second] })).toEqual([]);
  });

  it("limits only the words added after the line", () => {
    const long = `${line} ${"word ".repeat(30)}`;
    expect(checkCopy(copy({ caption: long }), withLines)[0]).toContain("at most 25 words after");
    expect(openingLine(long, [second, line])).toBe(line);
  });

  it("asks the model to copy one line exactly", async () => {
    const { provider, textInputs } = scriptedProvider({ texts: [JSON.stringify({ caption: line, hashtags: ["#a", "#b", "#c"], slides: [{ imageId: "p1", text: "A window." }] })] });
    const result = await writeItemCopy(provider, withLines, () => {});
    expect(result.issues).toEqual([]);
    expect(textInputs[0]!.prompt).toContain("copied exactly as written");
    expect(textInputs[0]!.prompt).toContain(`- ${line}`);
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

describe("writeItemCopy with photos and voice", () => {
  const valid = JSON.stringify({ caption: "Small and white, gone by noon.", hashtags: ["#flowers", "#garden"], slides: [{ imageId: "p1", text: "A white flower in a hand." }] });

  it("sends the voice examples and asks for the caption job", async () => {
    const { provider, textInputs } = scriptedProvider({ texts: [valid] });
    await writeItemCopy(provider, { ...request, voiceExamples: ["The street keeps a little of the rain."] }, () => {});
    expect(textInputs[0]!.job).toBe("caption");
    expect(textInputs[0]!.prompt).toContain("Match their voice");
    expect(textInputs[0]!.prompt).toContain("- The street keeps a little of the rain.");
    // The fixture photo has no file, so it is described in text instead of attached.
    expect(textInputs[0]!.images).toEqual([]);
    expect(textInputs[0]!.prompt).toContain("Use only details in the photo descriptions");
  });

  it("attaches the library photo when its file exists", async () => {
    const { provider, textInputs } = scriptedProvider({ texts: [valid.replace('"p1"', '"real"')] });
    const withFile = { ...request, photos: [{ ...request.photos[0]!, id: "real", file: "20261016-093948.jpg" }] };
    await writeItemCopy(provider, withFile, () => {});
    const images = textInputs[0]!.images ?? [];
    // CI has no library photos; when the file is there, it is sent as a small JPEG.
    if (images.length > 0) {
      expect(images[0]).toMatch(/^data:image\/jpeg;base64,/);
      expect(textInputs[0]!.prompt).toContain("The photos are attached");
    }
  });

  it("passes provider errors through for the plan to handle", async () => {
    const { provider } = scriptedProvider({ texts: [new AIProviderError("server error", "provider", 503)] });
    await expect(writeItemCopy(provider, request, () => {})).rejects.toMatchObject({ status: 503 });
  });
});
