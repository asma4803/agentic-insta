import { getDb } from "@/lib/db";
import { loadTopics } from "@/lib/library/content";
import { AgentError, MOODS, type Mood, type Topic } from "@/types/agent";

/**
 * Topics come from two places: hand-written files in content/library/topics, and topics the
 * planner proposes (usually from the photographer's note). A proposed topic starts as a draft
 * that only its own plan uses; once kept, every later plan can use it.
 */

interface TopicRow {
  id: string;
  title: string;
  theme: string;
  idea: string;
  moods: string;
  hooks: string;
  avoid: string;
  status: "draft" | "kept" | "discarded";
  plan_id: string | null;
  reason: string | null;
}

const list = (value: string): string[] => {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
};

function toTopic(row: TopicRow): Topic {
  const moods = new Set<string>(MOODS);
  return {
    id: row.id,
    title: row.title,
    theme: row.theme,
    idea: row.idea,
    moods: list(row.moods).filter((mood): mood is Mood => moods.has(mood)),
    hooks: list(row.hooks),
    avoid: list(row.avoid),
    source: "agent",
    status: row.status,
    ...(row.reason ? { reason: row.reason } : {}),
  };
}

function fileTopics(): Topic[] {
  return loadTopics().map((topic) => ({ ...topic, source: "file" as const }));
}

/** What a new plan may use: every topic file, plus proposed topics the photographer kept. */
export function loadPlanningTopics(): Topic[] {
  const kept = getDb().prepare("SELECT * FROM topics WHERE status = 'kept' ORDER BY created_at").all() as unknown as TopicRow[];
  return [...fileTopics(), ...kept.map(toTopic)];
}

/** Any topic by id, including drafts and discarded ones that plan items still refer to. */
export function findTopic(id: string): Topic | null {
  const fromFile = fileTopics().find((topic) => topic.id === id);
  if (fromFile) return fromFile;
  const row = getDb().prepare("SELECT * FROM topics WHERE id = ?").get(id) as unknown as TopicRow | undefined;
  return row ? toTopic(row) : null;
}

/** Topics the planner proposed while building this plan. */
export function listPlanTopics(planId: string): Topic[] {
  const rows = getDb()
    .prepare("SELECT * FROM topics WHERE plan_id = ? AND status != 'discarded' ORDER BY created_at")
    .all(planId) as unknown as TopicRow[];
  return rows.map(toTopic);
}

export function allTopicIds(): Set<string> {
  const rows = getDb().prepare("SELECT id FROM topics").all() as Array<{ id: string }>;
  return new Set([...fileTopics().map((topic) => topic.id), ...rows.map((row) => row.id)]);
}

export function saveProposedTopics(planId: string, topics: Topic[]) {
  const now = new Date().toISOString();
  const insert = getDb().prepare(
    `INSERT INTO topics (id, title, theme, idea, moods, hooks, avoid, status, plan_id, reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
  );
  for (const topic of topics) {
    insert.run(
      topic.id,
      topic.title,
      topic.theme,
      topic.idea,
      JSON.stringify(topic.moods),
      JSON.stringify(topic.hooks),
      JSON.stringify(topic.avoid),
      planId,
      topic.reason ?? null,
      now,
      now,
    );
  }
}

export function setTopicStatus(id: string, status: "kept" | "discarded"): Topic {
  const result = getDb()
    .prepare("UPDATE topics SET status = ?, updated_at = ? WHERE id = ?")
    .run(status, new Date().toISOString(), id);
  if (result.changes === 0) throw new AgentError("That topic was not proposed by the planner.", 404);
  return findTopic(id)!;
}

/** A readable id for a proposed topic that no file or earlier topic uses. */
export function newTopicId(title: string, taken: Set<string>): string {
  const base = `note-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "topic"}`;
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  return id;
}
