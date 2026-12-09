// Step 14: the pure parts of the report task, run in Node (CI): how a report row maps to an MCP
// task (status, progress, the confirmation question, the result), how an answer is read, and the
// period a report covers. No database and no Worker: the rows here are hand-made.

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSummary, periodOf, summaryLines } from "../src/reports/summary.ts";
import {
  confirmationRequest,
  createTaskResult,
  firstMonth,
  POLL_INTERVAL_MS,
  readConfirmation,
  TaskIdSchema,
  taskView,
  type TaskRow,
} from "../src/reports/task-view.ts";

const ID = `RPT-${"0A".repeat(16)}`;
const row = (overrides: Partial<TaskRow> = {}): TaskRow => ({
  run_id: ID,
  year: 2026,
  months: 12,
  status: "running",
  stage: "reading orders: page 2",
  summary: null,
  reason: null,
  confirm_state: "none",
  input_key: null,
  created_at: "2026-12-09T10:00:00.000Z",
  updated_at: "2026-12-09T10:00:05.000Z",
  ttl_ms: "604800000",
  age_seconds: 5,
  ...overrides,
});
const view = (r: TaskRow, workflowStatus: string | null = null) => taskView(r, workflowStatus, summaryLines);

test("task IDs are RPT- and 32 upper-case hex characters (128 bits); step 13's 16-character IDs are not task IDs", () => {
  assert.equal(TaskIdSchema.safeParse(ID).success, true);
  for (const bad of [`RPT-${"0A".repeat(8)}`, `rpt-${"0a".repeat(16)}`, `RPT-${"0G".repeat(16)}`, `${ID}0`, ""]) {
    assert.equal(TaskIdSchema.safeParse(bad).success, false, bad);
  }
});

test("a running report is a working task whose statusMessage is its progress, with the spec's timing fields", () => {
  const v = view(row());
  assert.deepEqual(
    { status: v.status, statusMessage: v.statusMessage, ttlMs: v.ttlMs, pollIntervalMs: v.pollIntervalMs, createdAt: v.createdAt, lastUpdatedAt: v.lastUpdatedAt },
    { status: "working", statusMessage: "Reading orders: page 2.", ttlMs: 604_800_000, pollIntervalMs: POLL_INTERVAL_MS, createdAt: "2026-12-09T10:00:00.000Z", lastUpdatedAt: "2026-12-09T10:00:05.000Z" },
  );
  assert.equal(v.result, undefined);
  assert.equal(v.inputRequests, undefined);
});

test("a long report waiting for its answer is input_required, with one elicitation under its own key", () => {
  const v = view(row({ status: "awaiting_confirmation", months: 18, confirm_state: "pending", input_key: "confirm-size-1", stage: "waiting for your confirmation" }));
  assert.equal(v.status, "input_required");
  assert.deepEqual(Object.keys(v.inputRequests ?? {}), ["confirm-size-1"]);
  const ask = v.inputRequests?.["confirm-size-1"];
  assert.equal(ask?.method, "elicitation/create");
  assert.equal(ask?.params.mode, "form");
  assert.match(ask?.params.message ?? "", /18 months of orders \(2025-07 to 2026-12\)/);
  assert.deepEqual(ask?.params.requestedSchema.required, ["confirm"]);
});

test("once answered, the waiting report is working again (no question is asked twice)", () => {
  const v = view(row({ status: "awaiting_confirmation", months: 18, confirm_state: "accepted", input_key: "confirm-size-1" }));
  assert.equal(v.status, "working");
  assert.equal(v.inputRequests, undefined);
});

test("a saved report completes the task with the report as the result; publishing is a separate step", () => {
  const summary = buildSummary(2026, [[
    { kind: "month", id: "2026-03", name: "2026-03", orders: 2, units: 5, cents: 1234 },
    { kind: "total", id: "", name: "", orders: 2, units: 5, cents: 1234 },
  ]]);
  for (const status of ["awaiting_approval", "published"]) {
    const v = view(row({ status, summary, stage: status === "published" ? "published" : "waiting for approval" }));
    assert.equal(v.status, "completed");
    assert.equal(v.result?.isError, undefined);
    assert.equal(v.result?.structuredContent.summary?.revenue, "12.34");
    assert.equal(v.result?.structuredContent.run_id, ID);
    assert.match(v.result?.content[0]?.text ?? "", /2 orders, 5 units, revenue 12\.34/);
  }
});

test("a failed run, or one the Workflow reports as errored, is a completed task with an error result, never 'failed'", () => {
  const failed = view(row({ status: "failed", stage: "failed", reason: "Failed: a step kept failing." }));
  assert.equal(failed.status, "completed");
  assert.equal(failed.result?.isError, true);
  const errored = view(row(), "errored");
  assert.equal(errored.status, "completed");
  assert.equal(errored.result?.isError, true);
  assert.match(errored.statusMessage, /reading orders: page 2/);
  const neverStarted = view(row({ status: "starting", stage: "starting", age_seconds: 601 }));
  assert.equal(neverStarted.status, "completed");
  assert.equal(neverStarted.result?.isError, true);
});

test("a cancelled report is a cancelled task whose statusMessage says why", () => {
  const v = view(row({ status: "cancelled", stage: "cancelled", reason: "Cancelled: you chose not to run this report." }));
  assert.deepEqual({ status: v.status, statusMessage: v.statusMessage, result: v.result }, { status: "cancelled", statusMessage: "Cancelled: you chose not to run this report.", result: undefined });
});

test("CreateTaskResult carries the task with resultType task, never the question or the result inline", () => {
  const created = createTaskResult(view(row({ status: "awaiting_confirmation", months: 18, confirm_state: "pending", input_key: "confirm-size-1" })));
  assert.equal(created.resultType, "task");
  assert.equal(created.status, "input_required");
  assert.equal("inputRequests" in created, false);
  assert.equal("result" in created, false);
});

test("only an accept with confirm: true runs the report; decline, dismiss or false cancel it; anything else is ignored", () => {
  assert.equal(readConfirmation({ action: "accept", content: { confirm: true } }), "accept");
  assert.equal(readConfirmation({ action: "accept", content: { confirm: false } }), "decline");
  assert.equal(readConfirmation({ action: "decline" }), "decline");
  assert.equal(readConfirmation({ action: "cancel" }), "decline");
  for (const junk of [undefined, null, "yes", [true], { action: "accept" }, { action: "accept", content: { confirm: "true" } }, { action: "maybe" }, { confirm: true }]) {
    assert.equal(readConfirmation(junk), null, JSON.stringify(junk));
  }
});

test("a report covers `months` months ending with December of its year", () => {
  assert.deepEqual(periodOf(2026, 12), { from: "2026-01-01", to: "2027-01-01", monthKeys: Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`) });
  const long = periodOf(2026, 18);
  assert.equal(long.from, "2025-07-01");
  assert.equal(long.to, "2027-01-01");
  assert.equal(long.monthKeys.length, 18);
  assert.equal(firstMonth(2026, 24), "2025-01");
  assert.equal(firstMonth(2026, 1), "2026-12");
  const summary = buildSummary(2026, [[]], 18);
  assert.deepEqual({ months: summary.months, first: summary.first_month, n: summary.by_month.length, firstRow: summary.by_month[0]?.name }, { months: 18, first: "2025-07", n: 18, firstRow: "2025-07" });
});

test("the confirmation question states the size", () => {
  assert.match(confirmationRequest(2026, 24).params.message, /24 months of orders \(2025-01 to 2026-12\), more than a year/);
});
