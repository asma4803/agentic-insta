import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { describe, expect, it } from "vitest";

import { AIProviderError } from "@/lib/ai/provider";
import type { CallEvent } from "@/types/agent";

import { page, scriptedProvider } from "./fixtures";

const dir = mkdtempSync(path.join(tmpdir(), "planner-topics-"));
process.env.APP_DB_PATH = path.join(dir, "test.db");
const file = path.join(dir, "topics.md");

const { readDocumentTopics, syncTopicDocument } = await import("@/lib/planner/topicDocument");
const { findTopic, loadPlanningTopics, setTopicStatus } = await import("@/lib/planner/topics");

const events: CallEvent[] = [];
const emit = (event: CallEvent) => events.push(event);

const reply = (topics: Array<Record<string, unknown>>) => JSON.stringify({ topics });
const harsinghar = {
  id: null,
  title: "Harsinghar by the door",
  theme: "quiet-morning",
  idea: "The night-flowering jasmine outside the house, fallen at dawn.",
  moods: ["reflective", "sleepy"],
  hooks: [],
  avoid: ["calling it jasmine tea"],
  facts: ["It grows outside my house.", "The flowers fall before sunrise."],
  excerpt: "Harsinghar grows outside my house.",
};
const walks = { id: null, title: "Evening walks", theme: "night-life", idea: "Lanes after rain.", moods: ["casual"], facts: [] };

describe("readDocumentTopics", () => {
  it("keeps only valid fields, makes readable ids, and keeps a reused id only if it was saved", () => {
    const topics = readDocumentTopics(
      { topics: [{ ...harsinghar, id: "doc-made-up" }, walks, { ...walks }, { title: "No idea here" }] },
      page,
      new Set(["doc-evening-walks"]),
      new Set(["doc-evening-walks", "note-harsinghar-by-the-door"]),
    );
    expect(topics.map((topic) => topic.id)).toEqual(["doc-harsinghar-by-the-door", "doc-evening-walks"]);
    expect(topics[0]!.moods).toEqual(["reflective"]);
    expect(topics[0]!.facts).toHaveLength(2);
    // "night-life" is not a page theme: the topic keeps no theme rather than a wrong one.
    expect(topics[1]!.theme).toBe("");
  });

  it("keeps only lines that appear in the document word for word", () => {
    const document = "## Flowers\n- [v] Someone said, even flowers have their own life span.\n- [ ] Got these   from my Kiyari.";
    const [topic] = readDocumentTopics(
      { topics: [{ title: "Flowers", idea: "Flowers from my kiyari.", hooks: ["Someone said, even flowers have their own life span.", "Got these from my Kiyari.", "Got these from my garden."] }] },
      page,
      new Set(),
      new Set(),
      document,
    );
    expect(topic!.hooks).toEqual(["Someone said, even flowers have their own life span.", "Got these from my Kiyari."]);
  });

  it("refuses a reply without a topics list", () => {
    expect(() => readDocumentTopics({ nope: [] }, page, new Set(), new Set())).toThrow();
  });
});

describe("syncTopicDocument", () => {
  it("reads the file once, then costs nothing while it is unchanged", async () => {
    writeFileSync(file, "# Harsinghar\nHarsinghar grows outside my house.\n\n# Walks\nLanes after rain.");
    const { provider, textInputs } = scriptedProvider({ texts: [reply([harsinghar, walks])] });

    const first = await syncTopicDocument(provider, page, emit, file);
    expect(first).toMatchObject({ outcome: "read", topics: 2, note: null });
    expect(textInputs[0]!.job).toBe("planner");
    expect(textInputs[0]!.prompt).toContain("Harsinghar grows outside my house.");

    const planning = loadPlanningTopics();
    expect(planning.map((topic) => topic.id)).toEqual(["doc-harsinghar-by-the-door", "doc-evening-walks"]);
    expect(planning[0]).toMatchObject({ source: "document", status: "kept", facts: harsinghar.facts });

    const second = await syncTopicDocument(provider, page, emit, file);
    expect(second.outcome).toBe("unchanged");
    expect(textInputs).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ model: "local", purpose: "Read topics.md", status: "completed" });
  });

  it("updates topics in place when the file changes, and removes a dropped one", async () => {
    writeFileSync(file, "# Harsinghar\nHarsinghar grows outside my house. The flowers are orange-stemmed.");
    const { provider, textInputs } = scriptedProvider({
      texts: [reply([{ ...harsinghar, id: "doc-harsinghar-by-the-door", facts: ["The stems are orange."] }])],
    });

    const result = await syncTopicDocument(provider, page, emit, file);
    expect(result).toMatchObject({ outcome: "read", topics: 1 });
    // The model saw the saved ids, so it could reuse them.
    expect(textInputs[0]!.prompt).toContain("doc-evening-walks: Evening walks");

    expect(loadPlanningTopics().map((topic) => [topic.id, topic.facts])).toEqual([["doc-harsinghar-by-the-door", ["The stems are orange."]]]);
    // A plan item that used the dropped topic can still look it up.
    expect(findTopic("doc-evening-walks")).toMatchObject({ status: "removed" });
  });

  it("keeps the last good topics when the read fails, and tries again next time", async () => {
    writeFileSync(file, "# Harsinghar\nSomething new.");
    const { provider, textInputs } = scriptedProvider({ texts: ["not json at all", new AIProviderError("The model timed out.", "timeout")] });

    const unreadable = await syncTopicDocument(provider, page, emit, file);
    expect(unreadable.outcome).toBe("failed");
    expect(unreadable.note).toContain("the 1 topic from its last good read");
    expect(loadPlanningTopics()).toHaveLength(1);

    const timedOut = await syncTopicDocument(provider, page, emit, file);
    expect(timedOut.outcome).toBe("failed");
    expect(textInputs).toHaveLength(2);
  });

  it("does not let the Keep and Discard buttons change the photographer's own topics", () => {
    expect(() => setTopicStatus("doc-harsinghar-by-the-door", "discarded")).toThrow();
  });

  it("drops document topics when the file is gone", async () => {
    rmSync(file);
    const { provider, textInputs } = scriptedProvider({});
    const result = await syncTopicDocument(provider, page, emit, file);
    expect(result.outcome).toBe("missing");
    expect(result.note).toContain("no content/library/topics.md");
    expect(textInputs).toHaveLength(0);
    expect(loadPlanningTopics()).toEqual([]);
  });
});
