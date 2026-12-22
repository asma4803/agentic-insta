import { randomUUID } from "crypto";

import { getDb } from "@/lib/db";
import type { CallDetail, CallEvent, CallStatus } from "@/types/agent";

/**
 * The run log: every plan, ingest, and copy rewrite, with each model and tool call in it.
 * Recording never breaks a run: a database error here is logged and the run carries on.
 */

export type RunKind = "plan" | "ingest" | "retag" | "copy";
export type RunStatus = "running" | "completed" | "failed";

export interface RunSummary {
  id: string;
  kind: RunKind;
  label: string;
  status: RunStatus;
  startedAt: string;
  endedAt: string | null;
  planId: string | null;
  error: string | null;
  modelCalls: number;
  toolCalls: number;
  failedCalls: number;
  retries: number;
  totalTokens: number;
  /** Wall-clock time of the run; null while it is running. */
  durationMs: number | null;
}

export interface RunCall {
  id: string;
  seq: number;
  purpose: string;
  model: string;
  status: CallStatus;
  inputSummary: string;
  outputSummary: string | null;
  durationMs: number | null;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
  detail: CallDetail | null;
  startedAt: string;
}

export interface RunDetail extends RunSummary {
  calls: RunCall[];
}

type Emit = (event: CallEvent) => void;

export interface RunRecorder {
  readonly id: string;
  /** Wrap a stream callback: each event is saved, then forwarded without its detail. */
  emit(forward?: Emit): Emit;
  finish(result: { status: "completed" | "failed"; planId?: string; error?: string }): void;
}

const DETAIL_DAYS = 30;
/** A run still marked running after this long was cut off (server restart) and is closed as failed. */
const STALE_RUN_MS = 60 * 60 * 1000;

function safely(action: string, fn: () => void) {
  try {
    fn();
  } catch (error) {
    console.error(`[runs] Could not ${action}:`, error);
  }
}

function housekeeping(now: Date) {
  const db = getDb();
  db.prepare(
    "UPDATE agent_runs SET status = 'failed', ended_at = ?, error = 'The run was interrupted.' WHERE status = 'running' AND started_at < ?",
  ).run(now.toISOString(), new Date(now.getTime() - STALE_RUN_MS).toISOString());
  db.prepare(
    "UPDATE run_calls SET detail = NULL WHERE detail IS NOT NULL AND run_id IN (SELECT id FROM agent_runs WHERE started_at < ?)",
  ).run(new Date(now.getTime() - DETAIL_DAYS * 86_400_000).toISOString());
}

export function startRun(kind: RunKind, label: string): RunRecorder {
  const id = randomUUID();
  const now = new Date();
  safely("start a run", () => {
    housekeeping(now);
    getDb()
      .prepare("INSERT INTO agent_runs (id, kind, label, status, started_at) VALUES (?, ?, ?, 'running', ?)")
      .run(id, kind, label.slice(0, 200), now.toISOString());
  });

  // Models may reuse tool-call ids across turns; a finished id seen again becomes a new row.
  const storedIds = new Map<string, string>();
  const finished = new Set<string>();
  let reuse = 0;

  const storedIdFor = (event: CallEvent): string => {
    let stored = storedIds.get(event.id);
    if (!stored || (finished.has(stored) && event.status === "in_progress")) {
      stored = stored ? `${event.id}#${++reuse}` : event.id;
      storedIds.set(event.id, stored);
    }
    if (event.status !== "in_progress") finished.add(stored);
    return stored;
  };

  const record = (callId: string, event: CallEvent) =>
    safely("record a call", () => {
      const at = new Date().toISOString();
      getDb()
        .prepare(
          `INSERT INTO run_calls
             (run_id, call_id, seq, purpose, model, status, input_summary, output_summary, duration_ms,
              prompt_tokens, completion_tokens, total_tokens, detail, started_at, updated_at)
           VALUES (?, ?, (SELECT COUNT(*) + 1 FROM run_calls WHERE run_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (run_id, call_id) DO UPDATE SET
             purpose = excluded.purpose, model = excluded.model, status = excluded.status,
             input_summary = excluded.input_summary,
             output_summary = COALESCE(excluded.output_summary, output_summary),
             duration_ms = COALESCE(excluded.duration_ms, duration_ms),
             prompt_tokens = COALESCE(excluded.prompt_tokens, prompt_tokens),
             completion_tokens = COALESCE(excluded.completion_tokens, completion_tokens),
             total_tokens = COALESCE(excluded.total_tokens, total_tokens),
             detail = COALESCE(excluded.detail, detail),
             updated_at = excluded.updated_at`,
        )
        .run(
          id,
          callId,
          id,
          event.purpose,
          event.model,
          event.status,
          event.inputSummary,
          event.outputSummary ?? null,
          event.durationMs ?? null,
          event.usage?.promptTokens ?? null,
          event.usage?.completionTokens ?? null,
          event.usage?.totalTokens ?? null,
          event.detail ? JSON.stringify(event.detail) : null,
          at,
          at,
        );
    });

  return {
    id,
    emit(forward) {
      return (event) => {
        const callId = storedIdFor(event);
        record(callId, event);
        if (!forward) return;
        const { detail: _detail, ...visible } = event;
        forward({ ...visible, id: callId });
      };
    },
    finish({ status, planId, error }) {
      safely("finish a run", () => {
        getDb()
          .prepare("UPDATE agent_runs SET status = ?, ended_at = ?, plan_id = ?, error = ? WHERE id = ?")
          .run(status, new Date().toISOString(), planId ?? null, error?.slice(0, 1000) ?? null, id);
      });
    },
  };
}

interface RunRow {
  id: string;
  kind: RunKind;
  label: string;
  status: RunStatus;
  started_at: string;
  ended_at: string | null;
  plan_id: string | null;
  error: string | null;
  model_calls: number;
  tool_calls: number;
  failed_calls: number;
  retries: number;
  total_tokens: number;
}

const SUMMARY_SQL = `
  SELECT r.*,
    COALESCE(SUM(c.model != 'local'), 0) AS model_calls,
    COALESCE(SUM(c.model = 'local'), 0) AS tool_calls,
    COALESCE(SUM(c.status = 'failed'), 0) AS failed_calls,
    COALESCE(SUM(MAX(COALESCE(json_extract(c.detail, '$.attempts'), 1) - 1, 0)), 0) AS retries,
    COALESCE(SUM(c.total_tokens), 0) AS total_tokens
  FROM agent_runs r LEFT JOIN run_calls c ON c.run_id = r.id`;

function toSummary(row: RunRow): RunSummary {
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    planId: row.plan_id,
    error: row.error,
    modelCalls: row.model_calls,
    toolCalls: row.tool_calls,
    failedCalls: row.failed_calls,
    retries: row.retries,
    totalTokens: row.total_tokens,
    durationMs: row.ended_at ? Date.parse(row.ended_at) - Date.parse(row.started_at) : null,
  };
}

export function listRuns(limit = 20): RunSummary[] {
  const rows = getDb()
    .prepare(`${SUMMARY_SQL} GROUP BY r.id ORDER BY r.started_at DESC, r.rowid DESC LIMIT ?`)
    .all(Math.max(1, Math.min(100, limit))) as unknown as RunRow[];
  return rows.map(toSummary);
}

interface CallRow {
  call_id: string;
  seq: number;
  purpose: string;
  model: string;
  status: CallStatus;
  input_summary: string;
  output_summary: string | null;
  duration_ms: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  detail: string | null;
  started_at: string;
}

export function getRun(id: string): RunDetail | null {
  const db = getDb();
  const row = db.prepare(`${SUMMARY_SQL} WHERE r.id = ? GROUP BY r.id`).get(id) as unknown as RunRow | undefined;
  if (!row) return null;
  const calls = db
    .prepare("SELECT * FROM run_calls WHERE run_id = ? ORDER BY seq")
    .all(id) as unknown as CallRow[];
  return {
    ...toSummary(row),
    calls: calls.map((call) => ({
      id: call.call_id,
      seq: call.seq,
      purpose: call.purpose,
      model: call.model,
      status: call.status,
      inputSummary: call.input_summary,
      outputSummary: call.output_summary,
      durationMs: call.duration_ms,
      usage:
        call.total_tokens === null
          ? null
          : {
              promptTokens: call.prompt_tokens ?? 0,
              completionTokens: call.completion_tokens ?? 0,
              totalTokens: call.total_tokens,
            },
      detail: call.detail ? (JSON.parse(call.detail) as CallDetail) : null,
      startedAt: call.started_at,
    })),
  };
}
