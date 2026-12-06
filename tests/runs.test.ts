import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { describe, expect, it } from "vitest";

import type { CallEvent } from "@/types/agent";

process.env.APP_DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), "planner-runs-")), "test.db");
const { getRun, listRuns, startRun } = await import("@/lib/runs/store");

const event = (overrides: Partial<CallEvent>): CallEvent => ({
  type: "call",
  id: "call-1",
  status: "in_progress",
  model: "fake-model",
  purpose: "Planner: decide next step",
  inputSummary: "Turn 1",
  ...overrides,
});

describe("run log", () => {
  it("saves every call with its detail and streams it without the detail", () => {
    const run = startRun("plan", "1 week from 2026-12-07");
    const streamed: CallEvent[] = [];
    const emit = run.emit((forwarded) => streamed.push(forwarded));

    emit(event({}));
    emit(
      event({
        status: "completed",
        durationMs: 120,
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
        detail: { request: { messages: [] }, response: { choices: [] }, attempts: 2 },
      }),
    );
    emit(event({ id: "tool-t1", model: "local", purpose: "Tool: add_item", status: "completed", durationMs: 1 }));
    // A model that reuses a tool-call id gets a new row, not an overwrite.
    emit(event({ id: "tool-t1", model: "local", purpose: "Tool: finish", status: "in_progress" }));
    emit(event({ id: "tool-t1", model: "local", purpose: "Tool: finish", status: "completed" }));
    run.finish({ status: "completed", planId: "plan-1" });

    expect(streamed.every((forwarded) => forwarded.detail === undefined)).toBe(true);
    expect(streamed.at(-1)!.id).toBe("tool-t1#1");

    const [summary] = listRuns();
    expect(summary).toMatchObject({
      kind: "plan",
      status: "completed",
      planId: "plan-1",
      modelCalls: 1,
      toolCalls: 2,
      failedCalls: 0,
      retries: 1,
      totalTokens: 120,
    });
    expect(summary!.durationMs).not.toBeNull();

    const detail = getRun(summary!.id)!;
    expect(detail.calls.map((call) => call.purpose)).toEqual(["Planner: decide next step", "Tool: add_item", "Tool: finish"]);
    expect(detail.calls[0]!.detail).toMatchObject({ attempts: 2, request: { messages: [] } });
    expect(detail.calls[0]!.usage?.totalTokens).toBe(120);
  });

  it("records a failed run with its error", () => {
    const run = startRun("copy", "single · Quiet morning");
    run.emit()(event({ id: "call-9", status: "failed", outputSummary: "rate limited" }));
    run.finish({ status: "failed", error: "The AI service is rate-limiting requests." });
    const [latest] = listRuns(1);
    expect(latest).toMatchObject({ kind: "copy", status: "failed", failedCalls: 1, error: "The AI service is rate-limiting requests." });
  });

  it("returns null for an unknown run", () => {
    expect(getRun("nope")).toBeNull();
  });
});
