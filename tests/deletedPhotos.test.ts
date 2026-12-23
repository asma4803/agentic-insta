import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { describe, expect, it } from "vitest";

process.env.APP_DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), "planner-deleted-")), "test.db");
const { getDb } = await import("@/lib/db");
const { findImage, forgetPhotosWithoutFiles, insertImage } = await import("@/lib/library/images");

function addPhoto(id: string) {
  insertImage({
    id,
    file: `${id}.jpg`,
    sourceName: `${id}.jpg`,
    sourceSha256: `src-${id}`,
    sha256: `out-${id}`,
    phash: "0000000000000000",
    sourcePhash: "0000000000000000",
    width: 1080,
    height: 1350,
    description: `Photo ${id}.`,
    themes: [],
    moods: ["reflective"],
    subjects: [],
    tags: [],
    strength: 6,
    capturedAt: null,
  });
}

function holdBy(imageId: string, itemStatus: "proposed" | "approved") {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare("INSERT OR IGNORE INTO plans (id, created_at, settings, timezone) VALUES ('plan-1', ?, '{}', 'Asia/Karachi')").run(now);
  db.prepare(
    `INSERT INTO plan_items (id, plan_id, scheduled_at, format, topic_id, topic_title, mood, image_ids, reasoning, confidence, copy, status, created_at, updated_at)
     VALUES (?, 'plan-1', ?, 'single', 't', 'T', 'reflective', ?, 'r', 'medium', '{}', ?, ?, ?)`,
  ).run(`item-${imageId}`, now, JSON.stringify([imageId]), itemStatus, now, now);
  db.prepare("UPDATE images SET status = 'locked', locked_by = ? WHERE id = ?").run(`plan-item:item-${imageId}`, imageId);
}

describe("forgetPhotosWithoutFiles", () => {
  it("removes deleted photos that are unused or only proposed, and keeps approved history", () => {
    for (const id of ["unused-gone", "proposed-gone", "approved-gone", "still-here"]) addPhoto(id);
    holdBy("proposed-gone", "proposed");
    holdBy("approved-gone", "approved");

    const onDisk = new Set(["still-here"]);
    const removed = forgetPhotosWithoutFiles((image) => onDisk.has(image.id));

    expect(removed.sort()).toEqual(["proposed-gone", "unused-gone"]);
    expect(findImage("unused-gone")).toBeNull();
    expect(findImage("proposed-gone")).toBeNull();
    expect(findImage("approved-gone")).not.toBeNull();
    expect(findImage("still-here")).not.toBeNull();
    expect(forgetPhotosWithoutFiles((image) => onDisk.has(image.id))).toEqual([]);
  });
});
