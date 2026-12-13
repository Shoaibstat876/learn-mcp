import type { McpServer } from "@modelcontextprotocol/server";
import { toolOutcome } from "../audit/log";
import { DATABASE_UNAVAILABLE_TEXT } from "../db/tenant-db";
import { safeCode } from "../security/safe-log";
import type { Tenant } from "../tenant";
import { consoleSink, elapsedMs, emit, fromAuditOutcome, toolCallRecord, type LogSink } from "./log";
import { activeSpanIds, withSpan } from "./trace";

// Step 17: one structured log line and one span for EVERY tool call (README, Build step 5).
//
// Installed in src/server.ts after the audit wrapper (src/audit/log.ts) and the untrusted-text
// marker, so for each tool the layers are, outside in: audit -> untrusted marker -> this -> tool.
// This layer therefore times the tool itself and classifies the tool's own result. It writes no
// audit entry: the audit log keeps exactly one entry per call, as in Step 16.
//
// Arguments are rejected by the SDK BEFORE the tool's callback runs, so a callback wrapper never
// sees them. The SDK's validateToolInput is wrapped as well, to log those calls as
// errorType "validation" (test/offline/observability.test.ts pins this against an SDK upgrade).

/** True for the tenant database's own "could not answer" result (src/db/tenant-db.ts). */
function isDatabaseUnavailable(result: unknown): boolean {
  const first = (result as { isError?: unknown; content?: { type?: unknown; text?: unknown }[] } | null | undefined)?.content?.[0];
  return (result as { isError?: unknown } | null | undefined)?.isError === true && first?.type === "text" && first.text === DATABASE_UNAVAILABLE_TEXT;
}

export function observedCallback<A extends unknown[], R>(name: string, tenant: Tenant, sink: LogSink, callback: (...args: A) => R | Promise<R>): (...args: A) => Promise<R> {
  return (...args: A) => {
    const startedAt = Date.now();
    return withSpan(
      `tools/call ${name}`,
      {
        attributes: { "mcp.tool.name": name, "tenant.org_id": tenant.orgId, "request.id": tenant.requestId },
        statusOf: (result) => (toolOutcome(result).startsWith("error:") ? "error" : "ok"),
      },
      async () => {
        const base = { tool: name, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, traceId: tenant.traceId ?? activeSpanIds()?.traceId };
        let result: R;
        try {
          result = await callback(...args);
        } catch (error) {
          emit(sink, toolCallRecord({ ...base, durationMs: elapsedMs(startedAt), outcome: "error", errorType: "exception", code: safeCode(error) }));
          throw error;
        }
        const { outcome, errorType } = fromAuditOutcome(toolOutcome(result), isDatabaseUnavailable(result));
        emit(sink, toolCallRecord({ ...base, durationMs: elapsedMs(startedAt), outcome, errorType }));
        return result;
      },
    );
  };
}

type ValidateToolInput = (tool: unknown, args: unknown, name: string) => Promise<unknown>;

/** Makes every tool registered from now on logged and traced, and logs argument validation failures. */
export function observeToolCalls(server: McpServer, tenant: Tenant, sink: LogSink = consoleSink): void {
  const register = server.registerTool.bind(server) as (name: string, config: unknown, callback: (...args: unknown[]) => unknown) => unknown;
  // As in auditToolCalls: only the callback is replaced; the name and config pass through untouched.
  server.registerTool = ((name: string, config: unknown, callback: (...args: unknown[]) => unknown) =>
    register(name, config, observedCallback(name, tenant, sink, callback))) as typeof server.registerTool;

  // validateToolInput is the SDK's own step before a tool runs (McpServer, @modelcontextprotocol/server
  // 2.4.0). It is not part of the typed API, so it is reached through a cast and only if present.
  const internals = server as unknown as { validateToolInput?: ValidateToolInput };
  const validate = internals.validateToolInput;
  if (typeof validate !== "function") return;
  internals.validateToolInput = async (tool, args, name) => {
    const startedAt = Date.now();
    try {
      return await validate.call(server, tool, args, name);
    } catch (error) {
      emit(
        sink,
        toolCallRecord({
          tool: name, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId,
          traceId: tenant.traceId ?? activeSpanIds()?.traceId, durationMs: elapsedMs(startedAt), outcome: "error", errorType: "validation",
        }),
      );
      throw error;
    }
  };
}
