import * as z from "zod";
import type { ReportSummary } from "./summary";

// Step 14: turning a report row into what the MCP Tasks extension (io.modelcontextprotocol/tasks,
// 2026-07-28) sends: the task's status, its progress message, the question it is waiting on and,
// once the report is saved, its result. Pure functions with no Worker imports and only type
// imports from this folder, so test-node/report-tasks.test.ts runs them in Node (CI).
//
// How a report's state maps to a task's status:
//   starting, running                       working          statusMessage: the step it is on
//   awaiting_confirmation, answer pending   input_required   inputRequests: the size confirmation
//   awaiting_confirmation, answer accepted  working          (the run is about to pick it up)
//   awaiting_approval, published            completed        result: the saved report
//   refused/expired with a saved report     completed        result: the report, and why it stopped
//   failed, refused before saving           completed        result: isError, with the reason
//   cancelled                               cancelled        statusMessage: the reason
// "failed" is never used: the spec keeps it for protocol errors, and a run that failed is a tool
// error, which is a completed task whose result has isError: true.

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** A task ID is the Workflow instance ID: RPT- and 128 random bits. */
export const TaskIdSchema = z.string().regex(/^RPT-[0-9A-F]{32}$/);
/** How often a client should poll tasks/get. A report takes seconds to minutes. */
export const POLL_INTERVAL_MS = 5_000;
/** A row still "starting" after this long never got its Workflow (as in step 13's start.ts). */
const STALE_START_SECONDS = 600;
const NOT_STARTED = "Failed: the background job for this report could not be started. Start a new report with generate_sales_report.";

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** The report row as TASK_FOR_OWNER_SQL and LOCK_TASK_SQL return it. */
export interface TaskRow {
  run_id: string;
  year: number;
  months: number;
  status: string;
  stage: string;
  summary: ReportSummary | null;
  reason: string | null;
  confirm_state: string;
  input_key: string | null;
  created_at: string;
  updated_at: string;
  ttl_ms: string;
  age_seconds: number;
}

/** An elicitation the client shows the user, keyed in inputRequests. */
export interface ElicitationRequest {
  method: "elicitation/create";
  params: { mode: "form"; message: string; requestedSchema: { type: "object"; properties: Record<string, unknown>; required: string[] } };
}

/** What the tool result inside a finished task carries as structuredContent (the TaskStatus widget reads it). */
export interface ReportTaskResult {
  run_id: string;
  year: number;
  months: number;
  status: string;
  stage: string;
  finished: boolean;
  summary: ReportSummary | null;
  reason: string | null;
  next_step: string;
}

export interface CallToolResultLike {
  content: { type: "text"; text: string }[];
  structuredContent: ReportTaskResult;
  isError?: boolean;
}

/** The task, as tasks/get returns it. CreateTaskResult is the same without inputRequests and result. */
export interface TaskView {
  taskId: string;
  status: TaskStatus;
  statusMessage: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs: number;
  inputRequests?: Record<string, ElicitationRequest>;
  result?: CallToolResultLike;
}

const TERMINAL_ROW = new Set(["published", "refused", "expired", "failed", "cancelled"]);

/** "reading orders: page 3" -> "Reading orders: page 3." */
function sentence(text: string): string {
  const t = text.trim();
  if (t === "") return "";
  const s = t[0]?.toUpperCase() + t.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

/** The first month of a period of `months` months ending with December of `year`, YYYY-MM. */
export function firstMonth(year: number, months: number): string {
  const i = year * 12 + 11 - months + 1;
  return `${Math.floor(i / 12)}-${((i % 12) + 1).toString().padStart(2, "0")}`;
}

/** The size confirmation a long report asks for. */
export function confirmationRequest(year: number, months: number): ElicitationRequest {
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${months} months of orders (${firstMonth(year, months)} to ${year}-12), more than a year, ` +
        "so it reads more data and takes longer. Run it?",
      requestedSchema: {
        type: "object",
        properties: { confirm: { type: "boolean", title: "Run the report", description: `Yes to read ${months} months of orders now; no to cancel it.` } },
        required: ["confirm"],
      },
    },
  };
}

/**
 * The user's answer to the size confirmation, from tasks/update's inputResponses (untrusted). An
 * elicitation result is { action: "accept" | "decline" | "cancel", content? }. Only an accept with
 * confirm: true runs the report; a decline, a dismissal or confirm: false cancels it. Anything
 * else is not an answer and is ignored, as the spec says for unknown input.
 */
export function readConfirmation(value: unknown): "accept" | "decline" | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { action, content } = value as { action?: unknown; content?: unknown };
  if (action === "decline" || action === "cancel") return "decline";
  if (action !== "accept") return null;
  if (typeof content !== "object" || content === null) return null;
  const confirm = (content as { confirm?: unknown }).confirm;
  if (confirm === true) return "accept";
  if (confirm === false) return "decline";
  return null;
}

function nextStepFor(status: string, runId: string): string {
  switch (status) {
    case "awaiting_approval":
      return `A company admin reviews it and publishes it with approve_report (run_id ${runId}).`;
    case "published":
      return "Nothing: the report is published.";
    default:
      return "Start a new report with generate_sales_report if it is still needed.";
  }
}

/** The tool result a finished task carries: the report, or why there is none. */
export function reportResult(row: TaskRow, summaryText: (s: ReportSummary) => string[], override?: { status: string; reason: string }): CallToolResultLike {
  const status = override?.status ?? row.status;
  const reason = override?.reason ?? row.reason;
  const summary = status === "failed" ? null : row.summary;
  const structured: ReportTaskResult = {
    run_id: row.run_id,
    year: row.year,
    months: row.months,
    status,
    stage: row.stage,
    finished: TERMINAL_ROW.has(status),
    summary,
    reason,
    next_step: nextStepFor(status, row.run_id),
  };
  const lines = [
    summary !== null ? `Report ${row.run_id} is ready (${status.replace("_", " ")}).` : `Report ${row.run_id} has no result.`,
    reason ?? "",
    ...(summary !== null ? summaryText(summary) : []),
    `Next: ${structured.next_step}`,
  ].filter((l) => l !== "");
  return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: structured, ...(summary === null ? { isError: true } : {}) };
}

/**
 * The task for a report row. `workflowStatus` is the Workflow instance's own status when it was
 * looked up (only for a report still being built), so a run that errored shows as finished.
 */
export function taskView(row: TaskRow, workflowStatus: string | null, summaryText: (s: ReportSummary) => string[]): TaskView {
  const base = {
    taskId: row.run_id,
    createdAt: row.created_at,
    lastUpdatedAt: row.updated_at,
    ttlMs: Number(row.ttl_ms),
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  switch (row.status) {
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: row.reason ?? "Cancelled." };
    case "awaiting_confirmation":
      if (row.confirm_state === "pending" && row.input_key !== null) {
        return {
          ...base,
          status: "input_required",
          statusMessage: `Waiting for you to confirm a ${row.months}-month report.`,
          inputRequests: { [row.input_key]: confirmationRequest(row.year, row.months) },
        };
      }
      return { ...base, status: "working", statusMessage: "Confirmed; the report is starting." };
    case "starting":
    case "running": {
      if (workflowStatus === "errored" || workflowStatus === "terminated") {
        const reason = `Failed during "${row.stage}": a step kept failing after several tries. Start a new report with generate_sales_report.`;
        return { ...base, status: "completed", statusMessage: reason, result: reportResult(row, summaryText, { status: "failed", reason }) };
      }
      if (row.status === "starting" && row.age_seconds > STALE_START_SECONDS) {
        return { ...base, status: "completed", statusMessage: NOT_STARTED, result: reportResult(row, summaryText, { status: "failed", reason: NOT_STARTED }) };
      }
      return { ...base, status: "working", statusMessage: sentence(row.stage) || "Working." };
    }
    default: {
      // awaiting_approval, published, refused, expired, failed: the run has done what a task covers.
      const result = reportResult(row, summaryText);
      const message = result.isError === true ? (row.reason ?? "The report could not be built.") : row.reason ?? "The report is saved.";
      return { ...base, status: "completed", statusMessage: message, result };
    }
  }
}

/** CreateTaskResult: the task as tools/call returns it, with no result or question inline. */
export function createTaskResult(view: TaskView): Omit<TaskView, "inputRequests" | "result"> & { resultType: "task" } {
  const { inputRequests: _questions, result: _result, ...task } = view;
  return { resultType: "task", ...task };
}
