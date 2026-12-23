import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { describe, expect, it } from "vitest";

import { scriptedProvider } from "./fixtures";

const dir = mkdtempSync(path.join(tmpdir(), "planner-feedback-"));
process.env.APP_DB_PATH = path.join(dir, "test.db");
const file = path.join(dir, "preferences.md");

const { getDb } = await import("@/lib/db");
const { describeFeedback, learnPreferences, listFeedback, readPreferences, recordFeedback } = await import("@/lib/planner/feedback");
const { patchItem } = await import("@/lib/workflows/planItems");

const item = (id: string) => ({ id, format: "reel" as const, topicTitle: "Flowers from my kiyari", imageIds: ["a", "b"] });

function savedItem(id: string) {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare("INSERT OR IGNORE INTO plans (id, created_at, settings, timezone) VALUES ('plan-1', ?, '{}', 'Asia/Karachi')").run(now);
  db.prepare(
    `INSERT INTO plan_items (id, plan_id, scheduled_at, format, topic_id, topic_title, mood, image_ids, reasoning, confidence, copy, status, created_at, updated_at)
     VALUES (?, 'plan-1', ?, 'single', 't', 'Old city lanes', 'reflective', '[]', 'r', 'medium', ?, 'proposed', ?, ?)`,
  ).run(id, now, JSON.stringify({ caption: "Lanes after rain.", hashtags: [], slides: [], issues: [] }), now, now);
}

describe("feedback", () => {
  it("records a rejection with its reason from the item action", () => {
    savedItem("item-1");
    patchItem("item-1", { action: "reject", reason: "caption", note: "too generic" });
    const [row] = listFeedback(1);
    expect(row).toMatchObject({ kind: "reject", reason: "caption", note: "too generic", topicTitle: "Old city lanes" });
    expect(describeFeedback(row!)).toBe('Rejected a single on "Old city lanes" (): caption off; note: too generic.');
  });

  it("ignores an unknown reason instead of failing the rejection", () => {
    savedItem("item-2");
    patchItem("item-2", { action: "reject", reason: "vibes" });
    expect(listFeedback(1)[0]).toMatchObject({ kind: "reject", reason: null });
  });

  it("learns only after enough new feedback, and keeps the photographer's own rules", async () => {
    writeFileSync(file, "# Preferences\n\nNever post on Fridays.\n");
    const { provider, textInputs } = scriptedProvider({ texts: ["- Reel captions get rejected; use the photographer's own line (3 of 3).\n- Approved: short captions."] });

    // 2 so far: not enough.
    expect((await learnPreferences(provider, () => {}, file)).outcome).toBe("not-yet");
    for (const n of [1, 2, 3]) recordFeedback(item(`reel-${n}`), { kind: "reject", reason: "caption" });

    const result = await learnPreferences(provider, () => {}, file);
    expect(result).toMatchObject({ outcome: "learned", newFeedback: 5 });
    expect(textInputs[0]!.prompt).toContain("Never post on Fridays.");
    expect(textInputs[0]!.prompt).toContain('Rejected a reel on "Flowers from my kiyari" (a, b): caption off.');

    const text = readFileSync(file, "utf8");
    expect(text).toContain("Never post on Fridays.");
    expect(text).toContain("- Reel captions get rejected");
    expect(readPreferences(file)).toContain("Learned from the photographer's feedback:");
    expect(readPreferences(file)).not.toContain("<!--");

    // Nothing new since: no second call.
    expect((await learnPreferences(provider, () => {}, file)).outcome).toBe("not-yet");
    expect(textInputs).toHaveLength(1);
  });

  it("rewrites only the learned section, and leaves the file alone when the call fails", async () => {
    for (const n of [4, 5, 6, 7, 8]) recordFeedback(item(`reel-${n}`), { kind: "approve", before: "Short." });
    const before = readFileSync(file, "utf8");

    const failing = scriptedProvider({ texts: ["no bullet points here"] });
    expect((await learnPreferences(failing.provider, () => {}, file)).outcome).toBe("failed");
    expect(readFileSync(file, "utf8")).toBe(before);

    const ok = scriptedProvider({ texts: ["- Short captions are approved (5 of 5)."] });
    await learnPreferences(ok.provider, () => {}, file);
    const after = readFileSync(file, "utf8");
    expect(after).toContain("Never post on Fridays.");
    expect(after).toContain("- Short captions are approved (5 of 5).");
    expect(after).not.toContain("Reel captions get rejected");
    expect(after.match(/<!-- learned/g)).toHaveLength(1);
  });

  it("creates the file when there is none", async () => {
    const fresh = path.join(dir, "new-preferences.md");
    getDb().prepare("DELETE FROM meta WHERE key = 'preferences_learned_seq'").run();
    const { provider } = scriptedProvider({ texts: ["- Something learned."] });
    await learnPreferences(provider, () => {}, fresh);
    expect(existsSync(fresh)).toBe(true);
    expect(readFileSync(fresh, "utf8")).toContain("# Preferences");
  });
});
