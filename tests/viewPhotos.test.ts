import { describe, expect, it, vi } from "vitest";

import { AIProviderError, type ChatMessage } from "@/lib/ai/provider";
import { runPlanner, type PlannerInput } from "@/lib/planner/agent";
import type { PageProfile } from "@/lib/planner/pageProfile";
import { addDays, localDay } from "@/lib/planner/schedule";

import { page, photo, scriptedProvider, topics } from "./fixtures";

// No real files in tests: a photo's "image" is a data URL naming it; "gone" has no file.
vi.mock("@/lib/library/thumbnails", () => ({
  photoDataUrl: async (image: { id: string }) => (image.id === "gone" ? null : `data:image/jpeg;base64,${image.id}`),
}));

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
  photos: ["p1", "p2", "p3", "gone"].map((id) => photo(id, "quiet-morning")),
  approved: [],
};

const add = { name: "add_item", args: { slot: `${addDays(start, 0)}T19:00`, format: "single", photoIds: ["p2"], topicId: "morning", mood: "reflective", reasoning: "The sharpest frame of the three, seen side by side.", confidence: "high" } };
const finish = { name: "finish", args: { summary: "One post: the strongest frame of the morning series." } };

const imageMessages = (messages: ChatMessage[]) =>
  messages.filter((message) => message.role === "user" && Array.isArray(message.content));
const imageUrls = (message: ChatMessage) =>
  Array.isArray(message.content) ? message.content.flatMap((part) => (part.type === "image_url" ? [part.image_url.url] : [])) : [];

describe("view_photos", () => {
  it("shows the photos as images in the next message, labelled by id", async () => {
    const { provider, seen } = scriptedProvider({
      turns: [{ calls: [{ name: "view_photos", args: { photoIds: ["p1", "p2", "nope"] } }] }, { calls: [add] }, { calls: [finish] }],
    });
    const result = await runPlanner(input, provider, () => {});
    expect(result.items.map((item) => item.photoIds)).toEqual([["p2"]]);

    const shown = imageMessages(seen[1]!);
    expect(shown).toHaveLength(1);
    expect(imageUrls(shown[0]!)).toEqual(["data:image/jpeg;base64,p1", "data:image/jpeg;base64,p2"]);
    expect(JSON.stringify(shown[0]!.content)).toContain("Photo p1:");
    const toolReply = seen[1]!.find((message) => message.role === "tool")!;
    expect(toolReply.content).toContain("Not shown: nope");
  });

  it("keeps only the latest photos as images, and says when a file is missing", async () => {
    const { provider, seen } = scriptedProvider({
      turns: [
        { calls: [{ name: "view_photos", args: { photoIds: ["p1"] } }] },
        { calls: [{ name: "view_photos", args: { photoIds: ["p3", "gone"] } }] },
        { calls: [add] },
        { calls: [finish] },
      ],
    });
    await runPlanner(input, provider, () => {});
    const third = seen[2]!;
    expect(imageMessages(third)).toHaveLength(1);
    expect(imageUrls(imageMessages(third)[0]!)).toEqual(["data:image/jpeg;base64,p3"]);
    expect(JSON.stringify(imageMessages(third)[0]!.content)).toContain("Could not be loaded: gone");
    expect(third.some((message) => message.role === "user" && typeof message.content === "string" && message.content.includes("looked at earlier: p1"))).toBe(true);
  });

  it("drops the images and carries on when the model refuses them", async () => {
    const { provider, seen } = scriptedProvider({
      turns: [
        { calls: [{ name: "view_photos", args: { photoIds: ["p1"] } }] },
        new AIProviderError("The model does not accept images.", "provider", 400),
        { calls: [{ name: "view_photos", args: { photoIds: ["p2"] } }] },
        { calls: [add] },
        { calls: [finish] },
      ],
    });
    const result = await runPlanner(input, provider, () => {});
    expect(result.items).toHaveLength(1);
    // After the refusal no image is sent again, and the tool says why.
    for (const messages of seen.slice(2)) expect(imageMessages(messages)).toHaveLength(0);
    const replies = seen.at(-1)!.filter((message) => message.role === "tool").map((message) => message.content);
    expect(replies.some((reply) => reply.includes("cannot be shown images"))).toBe(true);
  });
});
