import * as workers from "cloudflare:workers";
import { safeSpanId, safeTraceId } from "./log";

// Step 17: custom spans (Workers tracing, open beta). cloudflare.config.ts turns tracing on; the
// runtime already records a span for each fetch, queue batch, binding call and subrequest. These
// helpers add named spans around OUR operations: each MCP tool call, each tenant transaction,
// each queue send and consume, and each Workflow start.
//
// Read this before trusting a trace:
//   - One request is one trace. A queue message or a Workflow run is handled LATER, in a NEW trace:
//     Workers does not carry trace context across Queues or Workflows. We carry the sending
//     trace's ids in the tenant envelope instead, record them on the consumer's span and log line
//     (producerTraceId), and add a span link where the runtime supports links. So a request and
//     its background work are two traces joined by ids, not one distributed trace.
//   - Durations: time only moves on I/O in Workers, so a span with no I/O can read 0 ms.
//   - Attributes are ids, names, counts and fixed codes only: never arguments, rows, SQL text,
//     emails, tokens or error messages (OBSERVABILITY.md).
//
// The tracing API is reached defensively: if this runtime (or a test runtime) has none, the work
// simply runs with no span, so tracing can never change what a tool does.

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

interface SpanLike {
  readonly isTraced: boolean;
  spanContext(): { traceId: string; spanId: string; traceFlags: number };
  setAttributes(attributes: SpanAttributes): unknown;
  setStatus(status: { code: "unset" | "ok" | "error"; message?: string }): unknown;
  addLink?(link: { context: { traceId: string; spanId: string; traceFlags: number }; attributes?: SpanAttributes }): unknown;
}
interface TracingLike {
  enterSpan<T>(name: string, callback: (span: SpanLike) => T): T;
  getActiveSpan(): SpanLike | undefined;
}

function tracingApi(): TracingLike | undefined {
  const candidate = (workers as unknown as { tracing?: Partial<TracingLike> }).tracing;
  return typeof candidate?.enterSpan === "function" && typeof candidate.getActiveSpan === "function" ? (candidate as TracingLike) : undefined;
}

/** The ids of the active span, when this request is traced. */
export function activeSpanIds(): { traceId: string; spanId: string } | undefined {
  try {
    const span = tracingApi()?.getActiveSpan();
    if (span === undefined || !span.isTraced) return undefined;
    const context = span.spanContext();
    const traceId = safeTraceId(context.traceId);
    const spanId = safeSpanId(context.spanId);
    return traceId !== undefined && spanId !== undefined ? { traceId, spanId } : undefined;
  } catch {
    return undefined;
  }
}

export interface SpanOptions {
  readonly attributes?: SpanAttributes;
  /** The trace that sent a queue message or started a Workflow: linked, not joined. */
  readonly linkTo?: { traceId?: string | undefined; spanId?: string | undefined } | undefined;
  /** Decides the span's status from the result (for results that report an error without throwing). */
  readonly statusOf?: (result: unknown) => "ok" | "error";
}

/**
 * Runs `work` inside a span named `name` (at most 64 bytes; the runtime cuts longer names). The span
 * ends when the work settles. A thrown error marks the span as an error, with the error's NAME only
 * (never its message), and is re-thrown unchanged.
 */
export async function withSpan<T>(name: string, options: SpanOptions, work: () => Promise<T>): Promise<T> {
  const tracing = tracingApi();
  if (tracing === undefined) return work();
  return tracing.enterSpan(name, async (span) => {
    try {
      if (options.attributes !== undefined) span.setAttributes(options.attributes);
      const traceId = safeTraceId(options.linkTo?.traceId);
      const spanId = safeSpanId(options.linkTo?.spanId);
      if (traceId !== undefined && spanId !== undefined && typeof span.addLink === "function") {
        span.addLink({ context: { traceId, spanId, traceFlags: 1 }, attributes: { "link.kind": "producer" } });
      }
    } catch {
      // A rejected attribute or link never stops the work.
    }
    let result: T;
    try {
      result = await work();
    } catch (error) {
      try {
        span.setStatus({ code: "error", message: error instanceof Error ? error.name : "Error" });
      } catch {
        // Ignored, as above.
      }
      throw error;
    }
    try {
      span.setStatus({ code: options.statusOf?.(result) ?? "ok" });
    } catch {
      // Ignored, as above.
    }
    return result;
  });
}
