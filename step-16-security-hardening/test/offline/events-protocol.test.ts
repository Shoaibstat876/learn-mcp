import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import { EVENTS_EXTENSION } from "../../src/events/catalog";
import { TASKS_EXTENSION } from "../../src/reports/task-view";
import { createServer } from "../../src/server";
import { withTenant, type Tenant } from "../../src/tenant";

// Step 15: the Events extension's protocol checks that need no database (npm run test:state, CI).
// STAND-INS, said plainly: the tenant is a fixed stand-in passed straight to the MCP handler (as in
// tasks-protocol.test.ts), so sign-in and membership are not exercised here; they are in the Neon
// suite (test/events/events-flow.test.ts). events/poll's subscription lives in the stand-in user's
// UserState on local Durable Object storage; no event reaches it here.

const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";
const handler = createMcpHandler(createServer, { route: "/mcp" });
const tenant: Tenant = { userId: "offlineUser1", orgId: "offlineOrg1", role: "member", tier: "shared", database: "HYPERDRIVE", requestId: "req-offline-events" };

type Rpc = { status: number; body: { result?: Record<string, unknown> & { isError?: boolean; content?: { text?: string }[] }; error?: { code: number; message: string } } };

let nextId = 1;
async function rpc(method: string, params: Record<string, unknown>, opts: { events?: boolean; tasks?: boolean; era?: "modern" | "legacy"; mcpName?: string } = {}): Promise<Rpc> {
  const era = opts.era ?? "modern";
  const tasks = opts.tasks ?? false;
  const events = opts.events ?? true;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": era === "modern" ? MODERN : LEGACY,
    Host: "localhost",
  };
  if (era === "modern") headers["Mcp-Method"] = method;
  const name = opts.mcpName ?? (typeof params.taskId === "string" ? params.taskId : typeof params.name === "string" ? params.name : typeof params.uri === "string" ? params.uri : undefined);
  if (era === "modern" && name !== undefined) headers["Mcp-Name"] = name;
  const capabilities = { extensions: { ...(tasks ? { [TASKS_EXTENSION]: {} } : {}), ...(events ? { [EVENTS_EXTENSION]: {} } : {}) } };
  // A 2025-era request carries no protocol envelope; only the capability is put in _meta, which
  // is exactly the case that must NOT get a task handle.
  const meta =
    era === "modern"
      ? {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-16-offline", version: "0.1.0" },
          "io.modelcontextprotocol/clientCapabilities": capabilities,
        }
      : { "io.modelcontextprotocol/clientCapabilities": capabilities };
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: meta } }),
  });
  const response = await handler.fetch(request, {
    authInfo: withTenant({ token: "offline-stand-in", clientId: "offline", scopes: ["stockroom:read", "stockroom:write"] }, tenant),
  } as Parameters<typeof handler.fetch>[1]);
  const text = await response.text();
  const data = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? (text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).at(-1) ?? "{}")
    : text || "{}";
  return { status: response.status, body: JSON.parse(data) as Rpc["body"] };
}

describe("Events: what the server advertises", () => {
  it("server/discover lists the Events extension next to Tasks and MCP Apps", async () => {
    const r = await rpc("server/discover", {});
    const extensions = (r.body.result?.capabilities as { extensions?: Record<string, unknown> } | undefined)?.extensions ?? {};
    expect(Object.keys(extensions)).toEqual(expect.arrayContaining([EVENTS_EXTENSION, TASKS_EXTENSION, "io.modelcontextprotocol/ui"]));
  });

  it("events/list describes both events, poll delivery, no arguments and a payload schema", async () => {
    const r = await rpc("events/list", {});
    const events = (r.body.result?.events ?? []) as { name: string; delivery: string[]; inputSchema: { properties: object }; payloadSchema: { properties?: Record<string, unknown> } }[];
    expect(events.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of events) {
      expect(e.delivery).toEqual(["poll"]);
      expect(e.inputSchema.properties).toEqual({});
    }
    expect(Object.keys(events[0]?.payloadSchema.properties ?? {}).sort()).toEqual(["currency", "customer", "order_date", "order_ref", "total"]);
    expect(Object.keys(events[1]?.payloadSchema.properties ?? {}).sort()).toEqual(["currency", "month", "threshold", "total"]);
  });

  it("lists the list_recent_events fallback as read-only and idempotent, with no company or user field", async () => {
    const r = await rpc("tools/list", {});
    const tool = ((r.body.result?.tools ?? []) as { name: string; annotations?: Record<string, boolean>; inputSchema: { properties?: Record<string, unknown> } }[]).find((t) => t.name === "list_recent_events");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(["before", "limit", "name"]);
  });
});

describe("Events: who may use them", () => {
  it("serves a client that did not declare the extension: the spec says a client MAY declare it", async () => {
    const list = await rpc("events/list", {}, { events: false });
    expect((list.body.result?.events as unknown[] | undefined)?.length).toBe(2);
    const poll = await rpc("events/poll", { name: "order.created", arguments: {}, cursor: null }, { events: false });
    expect(poll.body.result).toMatchObject({ events: [], truncated: false });
  });

  it("answers a 2025-era request as a server without Events would: -32601 Method not found", async () => {
    for (const [method, params] of [["events/list", {}], ["events/poll", { name: "order.created", arguments: {}, cursor: null }]] as const) {
      const r = await rpc(method, params, { era: "legacy" });
      expect(r.body.error?.code).toBe(-32601);
      expect(r.body.result).toBeUndefined();
    }
  });
});

describe("Events: events/poll", () => {
  it("starts from now with a null cursor, then answers an empty, well-formed page", async () => {
    const first = await rpc("events/poll", { name: "order.created", arguments: {}, cursor: null });
    const result = first.body.result as { events: unknown[]; cursor: string; truncated: boolean; hasMore: boolean; nextPollMs: number };
    expect(result).toMatchObject({ events: [], truncated: false, hasMore: false });
    expect(result.cursor).toMatch(/^c1-\d+$/);
    expect(result.nextPollMs).toBeGreaterThan(0);
    const next = await rpc("events/poll", { name: "order.created", arguments: {}, cursor: result.cursor });
    expect((next.body.result as { events: unknown[] }).events).toEqual([]);
  });

  it("refuses an unknown event name with NotFound", async () => {
    const r = await rpc("events/poll", { name: "orders.deleted", arguments: {}, cursor: null });
    expect(r.body.error?.code).toBe(-32023);
  });

  it("refuses arguments: every subscription is to the caller's own company, never one named in input", async () => {
    const r = await rpc("events/poll", { name: "order.created", arguments: { org_id: "someone-else" }, cursor: null });
    expect(r.body.error?.code).toBe(-32602);
  });

  it("treats a cursor it can't serve as a gap, never an error: truncated, with a fresh cursor", async () => {
    for (const cursor of ["../../other", "c1-999999999", "x".repeat(150)]) {
      const r = await rpc("events/poll", { name: "order.created", arguments: {}, cursor });
      expect(r.body.error).toBeUndefined();
      const result = r.body.result as { events: unknown[]; cursor: string; truncated: boolean };
      expect(result).toMatchObject({ events: [], truncated: true });
      expect(result.cursor).toMatch(/^c1-\d+$/);
    }
  });

  it("treats an absent cursor as null: start from now", async () => {
    const r = await rpc("events/poll", { name: "order.created", arguments: {} });
    expect(r.body.result).toMatchObject({ events: [], truncated: false, hasMore: false });
  });
});
