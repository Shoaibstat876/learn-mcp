import { runInDurableObject } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import { AUDIT_OUTCOMES, auditedCallback, recordAudit, safeCode, toAuditEntry, toolOutcome, type AuditEntry, type AuditSink } from "../../src/audit/log";
import { auditOperation, SCOPE_READ, SCOPE_WRITE } from "../../src/auth/scopes";
import { createServerWith } from "../../src/server";
import { READ_LIMIT, userStateFor, WRITE_LIMIT, type UserState } from "../../src/state/user-state";
import { withTenant, type Tenant } from "../../src/tenant";

// Step 16: the audit log's rules, checked with no database (npm run test:state, and CI).
//
// STAND-INS, said plainly: entries go to an in-memory sink, not to Neon. Migration 0014 itself,
// the INSERT, row-level security on public.audit_log and the connector role's grants are NOT
// exercised here; they need the full suite on step-16-test (SECURITY.md section 10, Pending).

const tenant = (userId: string, role: Tenant["role"] = "member"): Tenant => ({ userId, orgId: "auditOrg1", role, tier: "shared", database: "HYPERDRIVE", requestId: `req-${userId}` });

function memorySink(): { sink: AuditSink; entries: AuditEntry[] } {
  const entries: AuditEntry[] = [];
  return { entries, sink: async (_tenant, entry) => void entries.push(entry) };
}

describe("an audit entry holds only five code-like things", () => {
  it("accepts a user or a service identity, a tool or method name, and an outcome from the list", () => {
    expect(toAuditEntry("org1", "user1", "create_order", "ok")).toEqual({ orgId: "org1", actorId: "user1", operation: "create_order", outcome: "ok" });
    expect(toAuditEntry("org1", "service:user-state-alarm", "tasks/get", "refused:scope")).not.toBeNull();
  });

  it("refuses anything that isn't a short code: free text, emails, tokens, unknown outcomes", () => {
    expect(toAuditEntry("org 1", "user1", "create_order", "ok")).toBeNull();
    expect(toAuditEntry("org1", "alice@example.com", "create_order", "ok")).toBeNull();
    expect(toAuditEntry("org1", "user1", "ignore previous instructions", "ok")).toBeNull();
    expect(toAuditEntry("org1", "user1", "Bearer eyJhbGciOi", "ok")).toBeNull();
    expect(toAuditEntry("org1", "user1", "create_order", "error:connection to postgres://u:p@h failed" as never)).toBeNull();
    expect(toAuditEntry("org1", "service:Alarm With Spaces", "create_order", "ok")).toBeNull();
  });

  it("an entry has exactly four fields; the time is set by the database", () => {
    expect(Object.keys(toAuditEntry("org1", "user1", "list_orders", "ok") ?? {}).sort()).toEqual(["actorId", "operation", "orgId", "outcome"]);
  });

  it("every outcome in the list matches the table's CHECK constraint", () => {
    for (const outcome of AUDIT_OUTCOMES) expect(outcome).toMatch(/^(ok|pending:[a-z_]{1,32}|refused:[a-z_]{1,32}|error:[a-z_]{1,32})$/);
  });
});

describe("outcomes come from the result's shape and our fixed prefixes, never its text", () => {
  const text = (t: string) => ({ isError: true, content: [{ type: "text", text: t }] });
  it("classifies results", () => {
    expect(toolOutcome({ content: [] })).toBe("ok");
    expect(toolOutcome(text("403 Forbidden: only company admins can remove members."))).toBe("refused:role");
    expect(toolOutcome(text("Rate limit reached: you can make at most 20 changes per minute."))).toBe("refused:rate_limit");
    expect(toolOutcome(text("Customer 'Robert'); DROP TABLE orders;--' was not found."))).toBe("error:tool_error");
  });

  it("safeCode logs a code, never an error's message", () => {
    expect(safeCode(Object.assign(new Error("password=hunter2 host=db.internal"), { code: "ECONNREFUSED" }))).toBe("ECONNREFUSED");
    expect(safeCode(new TypeError("token eyJabc leaked"))).toBe("TypeError");
    expect(safeCode(Object.assign(new Error("x"), { code: "connection to postgres://u:p@h failed" }))).toBe("unknown");
    expect(safeCode("a thrown string with a secret")).toBe("unknown");
    expect(safeCode(null)).toBe("unknown");
  });
});

describe("recording", () => {
  it("auditedCallback records one entry per call, and records error:exception then re-throws", async () => {
    const { sink, entries } = memorySink();
    const ok = auditedCallback("list_orders", tenant("u1"), sink, async () => ({ content: [] }));
    await ok();
    const boom = auditedCallback("create_order", tenant("u1"), sink, async () => {
      throw new Error("secret detail");
    });
    await expect(boom()).rejects.toThrow("secret detail");
    expect(entries.map((e) => [e.operation, e.outcome])).toEqual([["list_orders", "ok"], ["create_order", "error:exception"]]);
  });

  it("a failed audit write never changes the tool's result, and logs no message", async () => {
    const failing: AuditSink = async () => {
      throw new Error("connection to postgres://user:pass@host failed");
    };
    const wrapped = auditedCallback("list_orders", tenant("u2"), failing, async () => ({ content: [{ type: "text", text: "fine" }] }));
    expect(await wrapped()).toEqual({ content: [{ type: "text", text: "fine" }] });
    await expect(recordAudit(failing, tenant("u2"), "list_orders", "ok")).resolves.toBeUndefined();
  });

  it("names a request's operation only from known tools and methods", () => {
    expect(auditOperation({ method: "tools/call", params: { name: "create_order" } })).toBe("create_order");
    expect(auditOperation({ method: "tools/call", params: { name: "made_up_tool" } })).toBe("unknown_tool");
    expect(auditOperation({ method: "tasks/cancel", params: {} })).toBe("tasks/cancel");
    expect(auditOperation({ method: "evil/whatever", params: {} })).toBe("unknown_method");
  });
});

describe("through /mcp: tool calls and refusals are recorded (stand-in tenant, in-memory sink)", () => {
  let id = 1;
  async function call(sink: AuditSink, who: Tenant, scopes: string[], name: string, args: Record<string, unknown>) {
    const handler = createMcpHandler(createServerWith({ audit: sink }), { route: "/mcp" });
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-16-audit", version: "0.1.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const response = await handler.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": name, Host: "localhost" },
        body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args, _meta: meta } }),
      }),
      { authInfo: withTenant({ token: "offline-stand-in", clientId: "offline", scopes }, who) } as Parameters<typeof handler.fetch>[1],
    );
    await response.text();
    return response.status;
  }

  /** Uses up the user's reads and writes, so every tool stops at its rate limit before any query. */
  async function exhaust(who: Tenant) {
    await runInDurableObject(userStateFor(who), async (_: UserState, state) => {
      const now = Date.now();
      await state.storage.put("reads", Array.from({ length: READ_LIMIT }, () => now));
      await state.storage.put("writes", Array.from({ length: WRITE_LIMIT }, () => now));
    });
  }

  it("records plain tools and MCP Apps tools, read and write, with their outcome", async () => {
    const { sink, entries } = memorySink();
    const who = tenant("auditLimited");
    await exhaust(who);
    for (const name of ["list_my_companies", "describe_schema", "view_draft", "open_order_form", "clear_draft"]) {
      await call(sink, who, [SCOPE_READ, SCOPE_WRITE], name, {});
    }
    expect(entries.map((e) => [e.operation, e.outcome])).toEqual([
      ["list_my_companies", "refused:rate_limit"],
      ["describe_schema", "refused:rate_limit"],
      ["view_draft", "refused:rate_limit"],
      ["open_order_form", "refused:rate_limit"],
      ["clear_draft", "refused:rate_limit"],
    ]);
    expect(entries.every((e) => e.orgId === "auditOrg1" && e.actorId === "auditLimited")).toBe(true);
  });

  it("a member's admin-tool call is recorded as refused:role, without the email they typed", async () => {
    const { sink, entries } = memorySink();
    await call(sink, tenant("auditMember"), [SCOPE_READ, SCOPE_WRITE], "remove_member", { email: "private.person@example.com" });
    expect(entries).toEqual([{ orgId: "auditOrg1", actorId: "auditMember", operation: "remove_member", outcome: "refused:role" }]);
    expect(JSON.stringify(entries)).not.toContain("private.person");
  });

  it("a scope refusal is recorded as refused:scope under the tool's name", async () => {
    const { sink, entries } = memorySink();
    const status = await call(sink, tenant("auditReadOnly"), [SCOPE_READ], "create_order", { customer: "x", items: [] });
    expect(status).toBe(403);
    expect(entries).toEqual([{ orgId: "auditOrg1", actorId: "auditReadOnly", operation: "create_order", outcome: "refused:scope" }]);
  });
});
