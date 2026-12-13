import { runInDurableObject } from "cloudflare:test";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import type { AuditEntry, AuditSink } from "../../src/audit/log";
import { SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE } from "../../src/auth/scopes";
import { DATABASE_UNAVAILABLE_TEXT } from "../../src/db/tenant-db";
import type { Outcome } from "../../src/imports/consumer";
import { emit, queueMessageRecord, requestRefusedRecord, safeTraceId, toolCallRecord, type LogSink } from "../../src/observability/log";
import { observeQueueMessages } from "../../src/observability/queue";
import { observedCallback } from "../../src/observability/tool-calls";
import { activeSpanIds, withSpan } from "../../src/observability/trace";
import { createServerWith } from "../../src/server";
import { READ_LIMIT, userStateFor, WRITE_LIMIT, type UserState } from "../../src/state/user-state";
import { parseEnvelope, toEnvelope, withTenant, type Tenant } from "../../src/tenant";

// Step 17: the structured operational log and the custom spans (OBSERVABILITY.md), with no database:
// the offline configuration points Hyperdrive at an address nothing listens on, so a tool that
// reaches the database gets the real "could not answer" result.
//
// STAND-INS, said plainly: lines go to an in-memory sink instead of console.log, and the tenant is
// a stand-in (no sign-in). Whether Workers Logs indexes the lines and whether traces appear in the
// dashboard can only be checked on the deployed Worker (Phase D).

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";
const tenant = (userId: string, role: Tenant["role"] = "member"): Tenant => ({ userId, orgId: "obsOrg1", role, tier: "shared", database: "HYPERDRIVE", requestId: `req-${userId}` });

function memoryLog(): { sink: LogSink; records: Record<string, unknown>[]; raw: string[] } {
  const raw: string[] = [];
  return { raw, get records() { return raw.map((line) => JSON.parse(line) as Record<string, unknown>); }, sink: (line) => void raw.push(line) };
}
function memoryAudit(): { sink: AuditSink; entries: AuditEntry[] } {
  const entries: AuditEntry[] = [];
  return { entries, sink: async (_tenant, entry) => void entries.push(entry) };
}

const TOOL_CALL_KEYS = ["event", "tool", "orgId", "userId", "requestId", "traceId", "durationMs", "outcome", "errorType", "code"];

describe("a tool_call record holds only fixed, checked fields", () => {
  it("keeps the README's fields: tool, user, company, duration, outcome (and request and trace ids)", () => {
    const record = toolCallRecord({ tool: "list_orders", orgId: "org1", userId: "user1", requestId: "req-1", traceId: TRACE, durationMs: 12.4, outcome: "ok", errorType: null });
    expect(record).toEqual({ event: "tool_call", tool: "list_orders", orgId: "org1", userId: "user1", requestId: "req-1", traceId: TRACE, durationMs: 12, outcome: "ok", errorType: null, code: undefined });
    expect(Object.keys(record)).toEqual(TOOL_CALL_KEYS);
  });

  it("writes 'invalid' instead of anything that is not the expected short code", () => {
    const record = toolCallRecord({ tool: "list orders; DROP", orgId: "a@b.com", userId: "user 1", requestId: "x".repeat(65), traceId: "not-a-trace", durationMs: -5, outcome: "error", errorType: "secret: hunter2" as never, code: "connect postgres://u:p@h" });
    expect(record).toMatchObject({ tool: "invalid", orgId: "invalid", userId: "invalid", requestId: "invalid", traceId: undefined, durationMs: 0, errorType: "invalid", code: "invalid" });
    expect(JSON.stringify(record)).not.toMatch(/a@b\.com|hunter2|postgres|DROP/);
  });

  it("accepts only real-looking trace ids", () => {
    expect(safeTraceId(TRACE)).toBe(TRACE);
    expect(safeTraceId(TRACE.toUpperCase())).toBeUndefined();
    expect(safeTraceId("0".repeat(32))).toBeUndefined();
    expect(safeTraceId(`${TRACE}\n{"event":"forged"}`)).toBeUndefined();
  });

  it("request_refused and queue_message records are checked the same way", () => {
    expect(requestRefusedRecord({ reason: "scope", operation: "create_order", orgId: "org1", userId: "u1", requestId: "r1" })).toMatchObject({ event: "request_refused", reason: "scope", operation: "create_order" });
    expect(requestRefusedRecord({ reason: "other" as never })).toMatchObject({ reason: "invalid" });
    expect(queueMessageRecord({ queue: "learn-mcp-step-17-events", requestId: "r1", producerTraceId: TRACE, attempts: 2, durationMs: 3, ack: false, note: "lookup-failed" })).toMatchObject({ event: "queue_message", producerTraceId: TRACE, outcome: "retry", note: "lookup-failed" });
  });

  it("a failing log sink never throws", () => {
    expect(() => emit(() => { throw new Error("sink down"); }, { event: "tool_call" })).not.toThrow();
  });
});

describe("observedCallback: one line per call, the tool's own result unchanged", () => {
  const who = tenant("obsUnit");
  it("logs success, a recoverable tool error, a database failure and an exception", async () => {
    const log = memoryLog();
    const ok = { content: [{ type: "text", text: "fine" }] };
    const toolError = { content: [{ type: "text", text: "No order with that reference." }], isError: true };
    const dbDown = { content: [{ type: "text", text: DATABASE_UNAVAILABLE_TEXT }], isError: true };
    expect(await observedCallback("list_orders", who, log.sink, async () => ok)()).toBe(ok);
    expect(await observedCallback("list_orders", who, log.sink, async () => toolError)()).toBe(toolError);
    expect(await observedCallback("list_orders", who, log.sink, async () => dbDown)()).toBe(dbDown);
    const boom = Object.assign(new Error("secret detail: postgres://u:p@h/db"), { code: "ECONNRESET" });
    await expect(observedCallback("list_orders", who, log.sink, async () => { throw boom; })()).rejects.toBe(boom);
    expect(log.records.map((r) => [r.outcome, r.errorType, r.code])).toEqual([
      ["ok", null, undefined],
      ["error", "tool_error", undefined],
      ["error", "database", undefined],
      ["error", "exception", "ECONNRESET"],
    ]);
    expect(log.raw.join("\n")).not.toMatch(/secret detail|postgres:\/\/|No order with/);
    for (const record of log.records) {
      expect(Object.keys(record).every((key) => TOOL_CALL_KEYS.includes(key))).toBe(true);
      expect(record.durationMs).toBeGreaterThanOrEqual(0);
    }
  });

  it("a logging failure does not change a successful result", async () => {
    const ok = { content: [{ type: "text", text: "fine" }] };
    expect(await observedCallback("list_orders", who, () => { throw new Error("log down"); }, async () => ok)()).toBe(ok);
  });
});

describe("through /mcp: every kind of call is logged once, with the audit log unchanged", () => {
  let id = 1;
  async function call(log: LogSink, audit: AuditSink, who: Tenant, scopes: string[], name: string, args: Record<string, unknown>) {
    const handler = createMcpHandler(createServerWith({ audit, log }), { route: "/mcp" });
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-17-observability", version: "0.1.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const response = await handler.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": name, Host: "localhost" },
        body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args, _meta: meta } }),
      }),
      { authInfo: withTenant({ token: "offline-stand-in-token", clientId: "offline", scopes }, who) } as Parameters<typeof handler.fetch>[1],
    );
    return { status: response.status, body: await response.text() };
  }

  async function exhaust(who: Tenant) {
    await runInDurableObject(userStateFor(who), async (_: UserState, state) => {
      const now = Date.now();
      await state.storage.put("reads", Array.from({ length: READ_LIMIT }, () => now));
      await state.storage.put("writes", Array.from({ length: WRITE_LIMIT }, () => now));
    });
  }

  it("a rate-limited call: one log line and still exactly one audit entry per call", async () => {
    const log = memoryLog();
    const audit = memoryAudit();
    const who = tenant("obsLimited");
    await exhaust(who);
    for (const name of ["list_my_companies", "view_draft", "open_order_form", "clear_draft"]) await call(log.sink, audit.sink, who, [SCOPE_READ, SCOPE_WRITE], name, {});
    expect(log.records.map((r) => [r.event, r.tool, r.outcome, r.errorType])).toEqual([
      ["tool_call", "list_my_companies", "refused", "rate_limit"],
      ["tool_call", "view_draft", "refused", "rate_limit"],
      ["tool_call", "open_order_form", "refused", "rate_limit"],
      ["tool_call", "clear_draft", "refused", "rate_limit"],
    ]);
    expect(audit.entries).toHaveLength(4);
    expect(log.records.every((r) => r.orgId === "obsOrg1" && r.userId === "obsLimited" && r.requestId === "req-obsLimited")).toBe(true);
  });

  it("a role refusal is logged without the email the caller typed, and without the token", async () => {
    const log = memoryLog();
    const audit = memoryAudit();
    await call(log.sink, audit.sink, tenant("obsMember"), [SCOPE_READ, SCOPE_WRITE], "remove_member", { email: "private.person@example.com" });
    expect(log.records).toEqual([expect.objectContaining({ tool: "remove_member", outcome: "refused", errorType: "role" })]);
    expect(log.raw.join("\n")).not.toMatch(/private\.person|example\.com|offline-stand-in-token/);
    expect(audit.entries).toHaveLength(1);
  });

  it("a scope refusal is one request_refused line (the tool never ran), next to its refused:scope audit entry", async () => {
    const log = memoryLog();
    const audit = memoryAudit();
    const { status } = await call(log.sink, audit.sink, tenant("obsReadOnly"), [SCOPE_READ], "create_order", { customer: "x", items: [] });
    expect(status).toBe(403);
    expect(log.records).toEqual([expect.objectContaining({ event: "request_refused", reason: "scope", operation: "create_order", userId: "obsReadOnly" })]);
    expect(audit.entries.map((e) => e.outcome)).toEqual(["refused:scope"]);
  });

  it("arguments the SDK refuses are logged as validation, never with the arguments", async () => {
    const log = memoryLog();
    const audit = memoryAudit();
    const { body } = await call(log.sink, audit.sink, tenant("obsBadArgs", "admin"), [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN], "remove_member", { email: 12345, note: "secret-note" });
    expect(body).toMatch(/Input validation error/);
    expect(log.records).toEqual([expect.objectContaining({ event: "tool_call", tool: "remove_member", outcome: "error", errorType: "validation" })]);
    expect(log.raw.join("\n")).not.toMatch(/12345|secret-note/);
    // Step 16 behaviour, unchanged: arguments refused before the tool runs are not audited.
    expect(audit.entries).toEqual([]);
  });

  it("a database that cannot answer is logged as errorType database (offline: Hyperdrive points nowhere)", async () => {
    const log = memoryLog();
    const audit = memoryAudit();
    await call(log.sink, audit.sink, tenant("obsDbDown"), [SCOPE_READ, SCOPE_WRITE], "describe_schema", {});
    expect(log.records).toEqual([expect.objectContaining({ tool: "describe_schema", outcome: "error", errorType: "database" })]);
    expect(audit.entries.map((e) => e.outcome)).toEqual(["error:tool_error"]);
  });

  it("a broken log sink changes nothing a caller or the audit log sees", async () => {
    const audit = memoryAudit();
    const quiet = memoryAudit();
    const who = tenant("obsSinkDown");
    await exhaust(who);
    const broken = await call(() => { throw new Error("log down"); }, audit.sink, who, [SCOPE_READ, SCOPE_WRITE], "view_draft", {});
    const normal = await call(memoryLog().sink, quiet.sink, who, [SCOPE_READ, SCOPE_WRITE], "view_draft", {});
    expect(broken.status).toBe(normal.status);
    expect(JSON.parse(broken.body).result).toEqual(JSON.parse(normal.body).result);
    expect(audit.entries.map((e) => e.outcome)).toEqual(quiet.entries.map((e) => e.outcome));
  });

  it("pins the SDK hook the validation log relies on (fails loudly if an upgrade removes it)", () => {
    const server = new McpServer({ name: "pin", version: "0.0.0" });
    expect(typeof (server as unknown as { validateToolInput?: unknown }).validateToolInput).toBe("function");
  });
});

describe("correlation across a queue: two traces joined by ids, never one", () => {
  const message = (attempts: number) => ({ attempts }) as unknown as Message<unknown>;

  it("the envelope carries the sending trace's ids, and a malformed id is dropped, not refused", () => {
    const envelope = toEnvelope({ ...tenant("obsQueue"), traceId: TRACE, spanId: SPAN });
    expect(envelope).toEqual({ orgId: "obsOrg1", userId: "obsQueue", requestId: "req-obsQueue", traceId: TRACE, spanId: SPAN });
    expect(toEnvelope(tenant("obsQueue"))).toEqual({ orgId: "obsOrg1", userId: "obsQueue", requestId: "req-obsQueue" });
    expect(parseEnvelope({ ...envelope, traceId: "</script>", spanId: 7 })).toEqual({ orgId: "obsOrg1", userId: "obsQueue", requestId: "req-obsQueue", traceId: undefined, spanId: undefined });
    // A message from before Step 17 (no trace fields) still parses.
    expect(parseEnvelope({ orgId: "obsOrg1", userId: "obsQueue", requestId: "req-old" })).toEqual({ orgId: "obsOrg1", userId: "obsQueue", requestId: "req-old" });
  });

  it("the consumer's line names the producer's trace and request; the handler gets the body unchanged", async () => {
    const log = memoryLog();
    const body = { v: 1, envelope: toEnvelope({ ...tenant("obsQueue"), traceId: TRACE, spanId: SPAN }), eventIds: ["e1"] };
    let seen: unknown;
    const handle = async (b: unknown): Promise<Outcome> => {
      seen = b;
      return { ack: true, note: "delivered" };
    };
    expect(await observeQueueMessages("learn-mcp-step-17-events", handle, log.sink)(body, message(1))).toEqual({ ack: true, note: "delivered" });
    expect(seen).toBe(body);
    expect(log.records).toEqual([expect.objectContaining({ event: "queue_message", queue: "learn-mcp-step-17-events", orgId: "obsOrg1", requestId: "req-obsQueue", producerTraceId: TRACE, attempts: 1, outcome: "ack", note: "delivered" })]);
  });

  it("a malformed message is still handed to the handler, a retry is logged as retry, and an exception is re-thrown", async () => {
    const log = memoryLog();
    const retry = async (): Promise<Outcome> => ({ ack: false, note: "lookup-failed" });
    expect(await observeQueueMessages("learn-mcp-step-17-order-imports", retry, log.sink)({ junk: true }, message(3))).toEqual({ ack: false, note: "lookup-failed" });
    const boom = new Error("consumer bug");
    await expect(observeQueueMessages("learn-mcp-step-17-order-imports", async () => { throw boom; }, log.sink)({}, message(1))).rejects.toBe(boom);
    expect(log.records.map((r) => [r.outcome, r.note, r.attempts, r.requestId])).toEqual([
      ["retry", "lookup-failed", 3, undefined],
      ["retry", "exception", 1, undefined],
    ]);
  });
});

describe("spans never change the work they wrap", () => {
  it("returns the result and re-throws the same error, whether or not this runtime traces", async () => {
    expect(await withSpan("test.span", { attributes: { a: 1 } }, async () => 42)).toBe(42);
    const boom = new Error("x");
    await expect(withSpan("test.span", {}, async () => { throw boom; })).rejects.toBe(boom);
    // Locally nothing is exported, so a span is not "traced" and no ids are read.
    const ids = activeSpanIds();
    expect(ids === undefined || (/^[0-9a-f]{32}$/.test(ids.traceId) && /^[0-9a-f]{16}$/.test(ids.spanId))).toBe(true);
  });
});
