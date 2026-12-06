import { randomUUID } from "crypto";

import { getDb, transaction } from "@/lib/db";
import { markImagesPosted, syncPostLocks } from "@/lib/library/images";
import { AgentError, type Mood } from "@/types/agent";
import type {
  Confidence,
  ItemCopy,
  Plan,
  PlanFormat,
  PlanItem,
  PlanItemStatus,
  PlanSettings,
  PlanTraceStep,
} from "@/types/plan";

/** Photos held by a plan item use this owner key in images.locked_by. */
export function itemLockOwner(itemId: string): string {
  return `plan-item:${itemId}`;
}

interface PlanRow {
  id: string;
  created_at: string;
  settings: string;
  timezone: string;
  summary: string;
  data_notes: string;
  model: string;
  trace: string;
}

interface ItemRow {
  id: string;
  plan_id: string;
  scheduled_at: string;
  format: PlanFormat;
  topic_id: string;
  topic_title: string;
  mood: Mood;
  image_ids: string;
  reasoning: string;
  confidence: Confidence;
  copy: string;
  status: PlanItemStatus;
  posted_at: string | null;
  updated_at: string;
}

function toItem(row: ItemRow): PlanItem {
  const item: PlanItem = {
    id: row.id,
    planId: row.plan_id,
    scheduledAt: row.scheduled_at,
    format: row.format,
    topicId: row.topic_id,
    topicTitle: row.topic_title,
    mood: row.mood,
    imageIds: JSON.parse(row.image_ids) as string[],
    reasoning: row.reasoning,
    confidence: row.confidence,
    copy: JSON.parse(row.copy) as ItemCopy,
    status: row.status,
    updatedAt: row.updated_at,
  };
  if (row.posted_at) item.postedAt = row.posted_at;
  return item;
}

function toPlan(row: PlanRow, items: PlanItem[]): Plan {
  return {
    id: row.id,
    createdAt: row.created_at,
    settings: JSON.parse(row.settings) as PlanSettings,
    timezone: row.timezone,
    summary: row.summary,
    dataNotes: JSON.parse(row.data_notes) as string[],
    model: row.model,
    trace: JSON.parse(row.trace) as PlanTraceStep[],
    items,
  };
}

function itemsFor(planId: string): PlanItem[] {
  const rows = getDb()
    .prepare("SELECT * FROM plan_items WHERE plan_id = ? ORDER BY scheduled_at, id")
    .all(planId) as unknown as ItemRow[];
  return rows.map(toItem);
}

export function getPlan(id: string): Plan | null {
  const row = getDb().prepare("SELECT * FROM plans WHERE id = ?").get(id) as unknown as
    | PlanRow
    | undefined;
  return row ? toPlan(row, itemsFor(row.id)) : null;
}

export function getLatestPlan(): Plan | null {
  const row = getDb()
    .prepare("SELECT * FROM plans WHERE status = 'active' ORDER BY created_at DESC LIMIT 1")
    .get() as unknown as PlanRow | undefined;
  return row ? toPlan(row, itemsFor(row.id)) : null;
}

export function getItem(id: string): PlanItem {
  const row = getDb().prepare("SELECT * FROM plan_items WHERE id = ?").get(id) as unknown as
    | ItemRow
    | undefined;
  if (!row) throw new AgentError("That plan item no longer exists.", 404);
  return toItem(row);
}

/** Approved items not yet posted, from any plan: they already own their dates. */
export function listApprovedItems(excludePlanId?: string): PlanItem[] {
  const rows = getDb()
    .prepare(
      "SELECT * FROM plan_items WHERE status = 'approved' AND plan_id != ? ORDER BY scheduled_at",
    )
    .all(excludePlanId ?? "") as unknown as ItemRow[];
  return rows.map(toItem);
}

/** Items you marked as posted, newest first: the page history the planner learns from. */
export function listPostedItems(limit = 30): PlanItem[] {
  const rows = getDb()
    .prepare(
      "SELECT * FROM plan_items WHERE status = 'posted' ORDER BY COALESCE(posted_at, scheduled_at) DESC LIMIT ?",
    )
    .all(limit) as unknown as ItemRow[];
  return rows.map(toItem);
}

export type NewPlanItem = Omit<PlanItem, "id" | "planId" | "status" | "updatedAt" | "postedAt">;

/**
 * Archive the previous active plans: their proposed items are dropped (photos released),
 * approved and posted items are kept as they are.
 */
export function retireProposedItems() {
  const db = getDb();
  transaction(db, () => {
    const now = new Date().toISOString();
    const proposed = db
      .prepare(
        "SELECT pi.id FROM plan_items pi JOIN plans p ON p.id = pi.plan_id WHERE p.status = 'active' AND pi.status = 'proposed'",
      )
      .all() as Array<{ id: string }>;
    for (const { id } of proposed) {
      syncPostLocks(itemLockOwner(id), []);
      db.prepare("UPDATE plan_items SET status = 'rejected', updated_at = ? WHERE id = ?").run(now, id);
    }
    db.prepare("UPDATE plans SET status = 'archived' WHERE status = 'active'").run();
  });
}

export function savePlan(input: {
  settings: PlanSettings;
  timezone: string;
  summary: string;
  dataNotes: string[];
  model: string;
  trace: PlanTraceStep[];
  items: NewPlanItem[];
}): Plan {
  const db = getDb();
  const planId = randomUUID();
  transaction(db, () => {
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO plans (id, created_at, settings, timezone, summary, data_notes, model, trace) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      planId,
      now,
      JSON.stringify(input.settings),
      input.timezone,
      input.summary,
      JSON.stringify(input.dataNotes),
      input.model,
      JSON.stringify(input.trace),
    );
    const insert = db.prepare(`
      INSERT INTO plan_items
        (id, plan_id, scheduled_at, format, topic_id, topic_title, mood, image_ids,
         reasoning, confidence, copy, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)
    `);
    for (const item of input.items) {
      const id = randomUUID();
      // Fails the whole save if a photo was taken meanwhile, so nothing is half-written.
      syncPostLocks(itemLockOwner(id), item.imageIds);
      insert.run(
        id,
        planId,
        item.scheduledAt,
        item.format,
        item.topicId,
        item.topicTitle,
        item.mood,
        JSON.stringify(item.imageIds),
        item.reasoning,
        item.confidence,
        JSON.stringify(item.copy),
        now,
        now,
      );
    }
  });
  return getPlan(planId)!;
}

export type ItemAction = "approve" | "reject" | "reopen" | "posted";

export function applyItemAction(id: string, action: ItemAction): PlanItem {
  const db = getDb();
  return transaction(db, () => {
    const item = getItem(id);
    const now = new Date().toISOString();
    const setStatus = (status: PlanItemStatus, postedAt: string | null = null) =>
      db
        .prepare("UPDATE plan_items SET status = ?, posted_at = ?, updated_at = ? WHERE id = ?")
        .run(status, postedAt, now, id);

    if (action === "approve") {
      if (item.status !== "proposed") {
        throw new AgentError("Only a proposed item can be approved.", 409);
      }
      setStatus("approved");
    } else if (action === "reject") {
      if (item.status === "posted") {
        throw new AgentError("A posted item cannot be rejected.", 409);
      }
      syncPostLocks(itemLockOwner(id), []);
      setStatus("rejected");
    } else if (action === "reopen") {
      if (item.status !== "rejected") {
        throw new AgentError("Only a rejected item can be brought back.", 409);
      }
      // Fails with a clear message if another item has taken one of its photos since.
      syncPostLocks(itemLockOwner(id), item.imageIds);
      setStatus("proposed");
    } else {
      if (item.status !== "approved" && item.status !== "proposed") {
        throw new AgentError("Only a planned item can be marked as posted.", 409);
      }
      markImagesPosted(item.imageIds);
      setStatus("posted", now);
    }
    return getItem(id);
  });
}

export function updateItem(
  id: string,
  patch: { copy?: ItemCopy; scheduledAt?: string; imageIds?: string[] },
): PlanItem {
  const db = getDb();
  return transaction(db, () => {
    const item = getItem(id);
    if (item.status === "posted" || item.status === "rejected") {
      throw new AgentError("Only a proposed or approved item can be edited.", 409);
    }
    const now = new Date().toISOString();
    if (patch.imageIds) {
      syncPostLocks(itemLockOwner(id), patch.imageIds);
      db.prepare("UPDATE plan_items SET image_ids = ?, updated_at = ? WHERE id = ?").run(
        JSON.stringify(patch.imageIds),
        now,
        id,
      );
    }
    if (patch.copy) {
      db.prepare("UPDATE plan_items SET copy = ?, updated_at = ? WHERE id = ?").run(
        JSON.stringify(patch.copy),
        now,
        id,
      );
    }
    if (patch.scheduledAt) {
      db.prepare("UPDATE plan_items SET scheduled_at = ?, updated_at = ? WHERE id = ?").run(
        patch.scheduledAt,
        now,
        id,
      );
    }
    return getItem(id);
  });
}
