import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync } from "fs";
import path from "path";
import { DatabaseSync } from "node:sqlite";

/**
 * One SQLite file for app state: the image library and its lifecycle now,
 * posts, Instagram media and run logs in later phases.
 * Uses Node's built-in node:sqlite, so there is no native dependency to build.
 */

const DEFAULT_DB_PATH = path.join(process.cwd(), "data", "app.db");
const MANIFEST_PATH = path.join(process.cwd(), "content", "library", "images", "manifest.json");
const FILES_DIR = path.join(process.cwd(), "content", "library", "images", "files");
const POSTS_PATH = path.join(process.cwd(), "data", "posts.json");

/** Each entry upgrades the schema by one version. Never edit a shipped entry; append a new one. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE images (
    id            TEXT PRIMARY KEY,
    file          TEXT NOT NULL UNIQUE,
    source_name   TEXT,
    source_sha256 TEXT,
    sha256        TEXT,
    phash         TEXT,
    width         INTEGER,
    height        INTEGER,
    description   TEXT NOT NULL,
    themes        TEXT NOT NULL DEFAULT '[]',
    moods         TEXT NOT NULL DEFAULT '[]',
    subjects      TEXT NOT NULL DEFAULT '[]',
    status        TEXT NOT NULL DEFAULT 'available'
                  CHECK (status IN ('available', 'locked', 'posted', 'rejected')),
    locked_by     TEXT,
    ingested_at   TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );
  CREATE INDEX images_status ON images (status);
  CREATE UNIQUE INDEX images_source_sha256 ON images (source_sha256) WHERE source_sha256 IS NOT NULL;
  CREATE INDEX images_sha256 ON images (sha256);

  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE plans (
    id          TEXT PRIMARY KEY,
    created_at  TEXT NOT NULL,
    settings    TEXT NOT NULL,
    timezone    TEXT NOT NULL,
    summary     TEXT NOT NULL DEFAULT '',
    data_notes  TEXT NOT NULL DEFAULT '[]',
    model       TEXT NOT NULL DEFAULT '',
    trace       TEXT NOT NULL DEFAULT '[]',
    status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived'))
  );

  CREATE TABLE plan_items (
    id            TEXT PRIMARY KEY,
    plan_id       TEXT NOT NULL REFERENCES plans (id) ON DELETE CASCADE,
    scheduled_at  TEXT NOT NULL,
    format        TEXT NOT NULL CHECK (format IN ('single', 'carousel', 'story', 'reel')),
    topic_id      TEXT NOT NULL,
    topic_title   TEXT NOT NULL,
    mood          TEXT NOT NULL,
    image_ids     TEXT NOT NULL,
    reasoning     TEXT NOT NULL,
    confidence    TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
    copy          TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'proposed'
                  CHECK (status IN ('proposed', 'approved', 'posted', 'rejected')),
    posted_at     TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );
  CREATE INDEX plan_items_plan ON plan_items (plan_id);
  CREATE INDEX plan_items_status ON plan_items (status, scheduled_at);
  `,
  `
  -- Posts already on Instagram, read from the Graph API. like_count and comments_count are
  -- the public counts; reach and saves need the insights permission and are not stored yet.
  CREATE TABLE ig_media (
    id              TEXT PRIMARY KEY,
    media_type      TEXT NOT NULL,
    product_type    TEXT,
    caption         TEXT NOT NULL DEFAULT '',
    permalink       TEXT,
    posted_at       TEXT NOT NULL,
    like_count      INTEGER,
    comments_count  INTEGER,
    slide_count     INTEGER NOT NULL DEFAULT 1,
    hashed          INTEGER NOT NULL DEFAULT 0,
    synced_at       TEXT NOT NULL
  );
  CREATE INDEX ig_media_posted ON ig_media (posted_at);

  -- One row per photo (or video cover) in a post, with its dHash and the library photo it matches.
  CREATE TABLE ig_media_images (
    media_id  TEXT NOT NULL REFERENCES ig_media (id) ON DELETE CASCADE,
    position  INTEGER NOT NULL,
    phash     TEXT NOT NULL,
    image_id  TEXT,
    distance  INTEGER,
    PRIMARY KEY (media_id, position)
  );

  -- Set when a library photo is found on Instagram, whatever its status.
  ALTER TABLE images ADD COLUMN instagram_media_id TEXT;
  -- dHash of the uncropped original. Instagram often has the original framing (e.g. 3:4), which
  -- the library's 4:5 crop no longer matches closely. Null for photos ingested before this.
  ALTER TABLE images ADD COLUMN source_phash TEXT;
  `,
  `
  -- One row per agent run: a plan, an ingest, or a copy rewrite.
  CREATE TABLE agent_runs (
    id          TEXT PRIMARY KEY,
    kind        TEXT NOT NULL,
    label       TEXT NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
    started_at  TEXT NOT NULL,
    ended_at    TEXT,
    plan_id     TEXT,
    error       TEXT
  );
  CREATE INDEX agent_runs_started ON agent_runs (started_at);

  -- Every model call and tool call in a run. detail holds the full request and response
  -- (inline images replaced by their size); it is cleared after 30 days.
  CREATE TABLE run_calls (
    run_id             TEXT NOT NULL REFERENCES agent_runs (id) ON DELETE CASCADE,
    call_id            TEXT NOT NULL,
    seq                INTEGER NOT NULL,
    purpose            TEXT NOT NULL,
    model              TEXT NOT NULL,
    status             TEXT NOT NULL,
    input_summary      TEXT NOT NULL,
    output_summary     TEXT,
    duration_ms        INTEGER,
    prompt_tokens      INTEGER,
    completion_tokens  INTEGER,
    total_tokens       INTEGER,
    detail             TEXT,
    started_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL,
    PRIMARY KEY (run_id, call_id)
  );
  `,
  `
  -- Open tagging: free tags and a strength score next to the page themes, the capture time
  -- (read from EXIF before it is stripped), and the series of near-simultaneous shots.
  ALTER TABLE images ADD COLUMN captured_at TEXT;
  ALTER TABLE images ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE images ADD COLUMN strength INTEGER;
  ALTER TABLE images ADD COLUMN series_id TEXT;
  -- Set when the photo was tagged with tags and strength; null means "retag me".
  ALTER TABLE images ADD COLUMN tagged_at TEXT;
  CREATE INDEX images_series ON images (series_id);

  -- Topics the planner proposes. Files in content/library/topics stay the hand-written source;
  -- a draft topic belongs to one plan until the photographer keeps or discards it.
  CREATE TABLE topics (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    theme       TEXT NOT NULL,
    idea        TEXT NOT NULL,
    moods       TEXT NOT NULL DEFAULT '[]',
    hooks       TEXT NOT NULL DEFAULT '[]',
    avoid       TEXT NOT NULL DEFAULT '[]',
    status      TEXT NOT NULL CHECK (status IN ('draft', 'kept', 'discarded')),
    plan_id     TEXT,
    reason      TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  `,
  `
  -- Topics also come from the photographer's own content/library/topics.md, read by the agent.
  -- source says who wrote a topic; facts are concrete details for captions; excerpt is the
  -- passage of the document a topic came from. A document topic dropped from the file is
  -- 'removed': plans stop using it, but items that already did can still look it up.
  CREATE TABLE topics_v2 (
    id          TEXT PRIMARY KEY,
    source      TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('agent', 'document')),
    title       TEXT NOT NULL,
    theme       TEXT NOT NULL,
    idea        TEXT NOT NULL,
    moods       TEXT NOT NULL DEFAULT '[]',
    hooks       TEXT NOT NULL DEFAULT '[]',
    avoid       TEXT NOT NULL DEFAULT '[]',
    facts       TEXT NOT NULL DEFAULT '[]',
    excerpt     TEXT,
    status      TEXT NOT NULL CHECK (status IN ('draft', 'kept', 'discarded', 'removed')),
    plan_id     TEXT,
    reason      TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  INSERT INTO topics_v2 (id, title, theme, idea, moods, hooks, avoid, status, plan_id, reason, created_at, updated_at)
    SELECT id, title, theme, idea, moods, hooks, avoid, status, plan_id, reason, created_at, updated_at FROM topics;
  DROP TABLE topics;
  ALTER TABLE topics_v2 RENAME TO topics;
  `,
  `
  -- What the photographer did with each item, so later plans can learn from it: why an item was
  -- rejected, how a caption or time was edited, what a regenerate note asked for, what was approved.
  -- The item is copied in (topic, format, photos, caption) so feedback outlives the item's plan.
  CREATE TABLE item_feedback (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id      TEXT NOT NULL,
    kind         TEXT NOT NULL CHECK (kind IN ('reject', 'approve', 'edit_caption', 'edit_time', 'regenerate')),
    reason       TEXT CHECK (reason IN ('photo', 'topic', 'caption', 'time', 'other')),
    note         TEXT,
    before       TEXT,
    after        TEXT,
    format       TEXT NOT NULL,
    topic_title  TEXT NOT NULL,
    image_ids    TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );
  `,
];

const globalForDb = globalThis as typeof globalThis & { __appDb?: DatabaseSync };

export function getDb(): DatabaseSync {
  if (globalForDb.__appDb) return globalForDb.__appDb;

  const dbPath = process.env.APP_DB_PATH?.trim() || DEFAULT_DB_PATH;
  mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  migrate(db);
  seedFromLegacyFiles(db);
  releaseLegacyDraftLocks(db);

  globalForDb.__appDb = db;
  return db;
}

/** Run fn inside one transaction. Nested calls join the outer transaction. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function migrate(db: DatabaseSync) {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let version = row.user_version; version < MIGRATIONS.length; version += 1) {
    transaction(db, () => {
      db.exec(MIGRATIONS[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    });
  }
}

export function getMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setMeta(db: DatabaseSync, key: string, value: string) {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

function readJsonFile(filePath: string): unknown {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim())
    : [];
}

/**
 * One-time import of the hand-written manifest and of the images that
 * data/posts.json already uses, so existing drafts keep their images.
 * Hashes and sizes are filled in later by the ingest backfill (it needs sharp, which is async).
 */
function seedFromLegacyFiles(db: DatabaseSync) {
  if (getMeta(db, "legacy_seed_v1")) return;

  transaction(db, () => {
    const now = new Date().toISOString();
    const manifest = readJsonFile(MANIFEST_PATH);
    const entries = isRecord(manifest) && Array.isArray(manifest.images) ? manifest.images : [];
    const insert = db.prepare(`
      INSERT OR IGNORE INTO images
        (id, file, source_name, sha256, description, themes, moods, subjects, status, ingested_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?)
    `);

    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      const file = typeof entry.file === "string" ? entry.file.trim() : "";
      const description = typeof entry.description === "string" ? entry.description.trim() : "";
      if (!id || !file || !description) continue;
      const absolute = path.resolve(FILES_DIR, file);
      if (!absolute.startsWith(FILES_DIR + path.sep) || !existsSync(absolute)) continue;
      const sha256 = createHash("sha256").update(readFileSync(absolute)).digest("hex");
      insert.run(
        id,
        file,
        file,
        sha256,
        description,
        JSON.stringify(stringList(entry.themes)),
        JSON.stringify(stringList(entry.moods)),
        JSON.stringify(stringList(entry.subjects)),
        now,
        now,
      );
    }

    const postFile = readJsonFile(POSTS_PATH);
    const posts = isRecord(postFile) && Array.isArray(postFile.posts) ? postFile.posts : [];
    const setStatus = db.prepare(
      "UPDATE images SET status = ?, locked_by = ?, updated_at = ? WHERE id = ? AND status != 'posted'",
    );
    for (const post of posts) {
      if (!isRecord(post) || typeof post.id !== "string") continue;
      const ids = new Set<string>();
      for (const key of ["draft", "approvedSnapshot"] as const) {
        const draft = post[key];
        if (!isRecord(draft) || !Array.isArray(draft.slides)) continue;
        for (const slide of draft.slides) {
          if (isRecord(slide) && typeof slide.imageId === "string") ids.add(slide.imageId);
        }
      }
      const published = post.status === "published";
      for (const id of ids) {
        setStatus.run(published ? "posted" : "locked", published ? null : post.id, now, id);
      }
    }

    setMeta(db, "legacy_seed_v1", now);
  });
}

/**
 * The one-off "Draft post" screen was replaced by the planner, so nothing can show
 * its unapproved drafts any more. Give their photos back once; approved, failed,
 * and published posts keep theirs. data/posts.json itself is left untouched.
 */
function releaseLegacyDraftLocks(db: DatabaseSync) {
  if (getMeta(db, "legacy_draft_locks_released_v1")) return;
  transaction(db, () => {
    const postFile = readJsonFile(POSTS_PATH);
    const posts = isRecord(postFile) && Array.isArray(postFile.posts) ? postFile.posts : [];
    const release = db.prepare(
      "UPDATE images SET status = 'available', locked_by = NULL, updated_at = ? WHERE status = 'locked' AND locked_by = ?",
    );
    const now = new Date().toISOString();
    for (const post of posts) {
      if (isRecord(post) && typeof post.id === "string" && post.status === "draft") {
        release.run(now, post.id);
      }
    }
    setMeta(db, "legacy_draft_locks_released_v1", now);
  });
}
