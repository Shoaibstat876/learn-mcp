import type { AuditOutcome } from "../audit/log";
import { SAFE_ID } from "../tenant";

// Step 17: the structured operational log (OBSERVABILITY.md). One JSON line per tool call, per
// refused request, per queue message and per Workflow run, written with console.log so Workers
// Logs indexes every field and `npx cf o11y telemetry query` can filter on it.
//
// This module has no imports from the runtime, so Node tests can use it too. It writes ONLY the
// fields below, each checked against a fixed shape: never tool arguments, results, emails, names,
// tokens, headers, URLs, connection strings or error messages. A value that fails its check is
// replaced with "invalid", never written as it came.
//
// It is NOT the audit log (src/audit/log.ts): the audit log is the company's own record in Neon,
// read by the company; this log is for us, the operators, and lives in Workers Logs for 7 days.

/** The fixed reasons a call did not succeed. A new reason is added here and nowhere else. */
export const ERROR_TYPES = [
  "validation", // the SDK refused the arguments before the tool ran
  "scope", // the token lacks the scope the tool needs
  "role", // the user's role may not do this (403)
  "rate_limit",
  "confirmation", // waiting for, or refused, a confirmation
  "database", // the tenant database did not answer (a recoverable error)
  "tool_error", // the tool returned another recoverable error
  "exception", // the tool threw: an unexpected failure
] as const;
export type ErrorType = (typeof ERROR_TYPES)[number];

export type Outcome = "ok" | "pending" | "refused" | "error";

const TOOL_NAME = /^[a-z][a-z0-9_/]{0,63}$/;
const REQUEST_ID = /^[A-Za-z0-9-]{1,64}$/;
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
const CODE = /^[A-Za-z0-9_.-]{1,40}$/;
const QUEUE_NAME = /^[a-z0-9-]{1,63}$/;

const checked = (value: string | undefined, shape: RegExp): string | undefined => (value === undefined ? undefined : shape.test(value) ? value : "invalid");

/** A trace id, only if it looks like one (32 lowercase hex characters, not all zeros). */
export function safeTraceId(value: unknown): string | undefined {
  return typeof value === "string" && TRACE_ID.test(value) && !/^0+$/.test(value) ? value : undefined;
}
/** A span id, only if it looks like one (16 lowercase hex characters, not all zeros). */
export function safeSpanId(value: unknown): string | undefined {
  return typeof value === "string" && SPAN_ID.test(value) && !/^0+$/.test(value) ? value : undefined;
}

/** Whole milliseconds, never negative. In Workers time only moves on I/O, so CPU-only work can read 0. */
export function elapsedMs(startedAt: number, now: number = Date.now()): number {
  return Math.max(0, Math.round(now - startedAt));
}

/** Where lines go. Production writes to console.log; tests pass a sink that keeps them. */
export type LogSink = (line: string) => void;
export const consoleSink: LogSink = (line) => console.log(line);

/** Writes one record as one JSON line. Never throws: a logging failure must not change a tool's result. */
export function emit(sink: LogSink, record: Record<string, string | number | boolean | null | undefined>): void {
  try {
    sink(JSON.stringify(record));
  } catch {
    // Nothing else to do: the call goes on exactly as it would have.
  }
}

export interface ToolCallFacts {
  readonly tool: string;
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
  readonly traceId?: string | undefined;
  readonly durationMs: number;
  readonly outcome: Outcome;
  readonly errorType: ErrorType | null;
  /** A short error code (safeCode), only for an exception. */
  readonly code?: string | undefined;
}

/** The tool_call record: the README's fields (tool, user, company, duration, outcome) plus request and trace ids. */
export function toolCallRecord(facts: ToolCallFacts) {
  return {
    event: "tool_call",
    tool: checked(facts.tool, TOOL_NAME),
    orgId: checked(facts.orgId, SAFE_ID),
    userId: checked(facts.userId, SAFE_ID),
    requestId: checked(facts.requestId, REQUEST_ID),
    traceId: safeTraceId(facts.traceId),
    durationMs: Number.isFinite(facts.durationMs) ? Math.max(0, Math.round(facts.durationMs)) : null,
    outcome: facts.outcome,
    errorType: facts.errorType !== null && (ERROR_TYPES as readonly string[]).includes(facts.errorType) ? facts.errorType : facts.errorType === null ? null : "invalid",
    code: checked(facts.code, CODE),
  };
}

/** The audit outcome (already decided from the result's shape) as a log outcome and error type. */
export function fromAuditOutcome(outcome: AuditOutcome, databaseError: boolean): { outcome: Outcome; errorType: ErrorType | null } {
  switch (outcome) {
    case "ok":
      return { outcome: "ok", errorType: null };
    case "pending:confirmation":
      return { outcome: "pending", errorType: "confirmation" };
    case "refused:confirmation":
      return { outcome: "refused", errorType: "confirmation" };
    case "refused:scope":
      return { outcome: "refused", errorType: "scope" };
    case "refused:role":
      return { outcome: "refused", errorType: "role" };
    case "refused:rate_limit":
      return { outcome: "refused", errorType: "rate_limit" };
    case "error:tool_error":
      return { outcome: "error", errorType: databaseError ? "database" : "tool_error" };
    case "error:exception":
      return { outcome: "error", errorType: "exception" };
  }
}

/** Why a request was refused before any tool ran. Fixed list, like the error types. */
export const REQUEST_REFUSALS = ["scope", "membership_gone", "tenant_unavailable"] as const;
export type RequestRefusal = (typeof REQUEST_REFUSALS)[number];

export function requestRefusedRecord(facts: { reason: RequestRefusal; operation?: string; orgId?: string; userId?: string; requestId?: string; traceId?: string | undefined }) {
  return {
    event: "request_refused",
    reason: (REQUEST_REFUSALS as readonly string[]).includes(facts.reason) ? facts.reason : "invalid",
    operation: checked(facts.operation, TOOL_NAME),
    orgId: checked(facts.orgId, SAFE_ID),
    userId: checked(facts.userId, SAFE_ID),
    requestId: checked(facts.requestId, REQUEST_ID),
    traceId: safeTraceId(facts.traceId),
  };
}

/**
 * One queue message handled by a consumer. `producerTraceId` is the trace that SENT the message,
 * carried in the tenant envelope: the consumer runs in a DIFFERENT trace, and this field (with the
 * shared requestId) is what joins the two. It is a correlation, not one distributed trace.
 */
export function queueMessageRecord(facts: {
  queue: string;
  orgId?: string | undefined;
  requestId?: string | undefined;
  producerTraceId?: string | undefined;
  traceId?: string | undefined;
  attempts: number;
  durationMs: number;
  ack: boolean;
  note: string;
}) {
  return {
    event: "queue_message",
    queue: checked(facts.queue, QUEUE_NAME),
    orgId: checked(facts.orgId, SAFE_ID),
    requestId: checked(facts.requestId, REQUEST_ID),
    producerTraceId: safeTraceId(facts.producerTraceId),
    traceId: safeTraceId(facts.traceId),
    attempts: Number.isInteger(facts.attempts) ? facts.attempts : null,
    durationMs: Math.max(0, Math.round(facts.durationMs)),
    outcome: facts.ack ? "ack" : "retry",
    note: checked(facts.note, CODE),
  };
}

/** A Workflow run starting, joined to the request that started it in the same way as a queue message. */
export function workflowRunRecord(facts: { workflow: string; orgId?: string; requestId?: string; producerTraceId?: string | undefined; traceId?: string | undefined; runId: string }) {
  return {
    event: "workflow_run",
    workflow: checked(facts.workflow, QUEUE_NAME),
    orgId: checked(facts.orgId, SAFE_ID),
    requestId: checked(facts.requestId, REQUEST_ID),
    producerTraceId: safeTraceId(facts.producerTraceId),
    traceId: safeTraceId(facts.traceId),
    runId: checked(facts.runId, /^RPT-([0-9A-F]{16}|[0-9A-F]{32})$/),
  };
}
