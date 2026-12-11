import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import {
  ALL_SCOPES,
  CHALLENGE_SCOPES,
  effectiveScopes,
  eligibleScopes,
  grantableScopes,
  ineligibleScopes,
  METHOD_SCOPES,
  NO_SCOPE_DEFAULT,
  parseScopeClaim,
  requiredScope,
  SCOPE_ADMIN,
  SCOPE_READ,
  SCOPE_WRITE,
  TOOL_SCOPES,
} from "../../src/auth/scopes";
import type { CompanyRole } from "../../src/auth/config";
import { createServer } from "../../src/server";
import { withTenant, type Tenant } from "../../src/tenant";

// Step 16: OAuth scopes, checked with no database (npm run test:state, and CI).
//
// STAND-INS, said plainly:
//   - the tenant and its scopes are passed straight to the MCP handler, the way src/index.ts
//     passes them after verifying a token and intersecting its scopes with the current role. The
//     token check itself, consent and refresh are NOT exercised here (they need the full suite on
//     step-16-test: SECURITY.md section 4 lists those tests as Pending);
//   - both Hyperdrive bindings point at an address nothing listens on. Every "gets past the scope
//     check" case below uses a call that is decided before the database (invalid arguments, or the
//     member role check), so nothing is written anywhere.

const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";
const handler = createMcpHandler(createServer, { route: "/mcp" });
const MEMBER_SCOPES = [SCOPE_READ, SCOPE_WRITE];
const ALL_STOCKROOM = [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN];

function tenantAs(role: CompanyRole, userId: string): Tenant {
  return { userId, orgId: "scopeOrg1", role, tier: "shared", database: "HYPERDRIVE", requestId: `req-${userId}` };
}

type Rpc = { status: number; challenge: string | null; body: { result?: Record<string, unknown> & { isError?: boolean; content?: { text?: string }[] }; error?: { code: number; message: string } } };

let nextId = 1;
async function rpc(method: string, params: Record<string, unknown>, who: { role: CompanyRole; scopes: string[]; userId?: string }, era: "modern" | "legacy" = "modern"): Promise<Rpc> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": era === "modern" ? MODERN : LEGACY,
    Host: "localhost",
  };
  if (era === "modern") {
    headers["Mcp-Method"] = method;
    const name = typeof params.name === "string" ? params.name : typeof params.uri === "string" ? params.uri : typeof params.taskId === "string" ? params.taskId : undefined;
    if (name !== undefined) headers["Mcp-Name"] = name;
  }
  const meta =
    era === "modern"
      ? {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-16-scopes", version: "0.1.0" },
          "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } },
        }
      : undefined;
  const id = nextId++;
  const body =
    era === "legacy" && method !== "initialize"
      ? JSON.stringify({ jsonrpc: "2.0", id, method, params })
      : JSON.stringify({ jsonrpc: "2.0", id, method, params: meta ? { ...params, _meta: meta } : params });
  const request = new Request("http://localhost/mcp", { method: "POST", headers, body });
  const tenant = tenantAs(who.role, who.userId ?? `scope${who.role}${who.scopes.length}`);
  const response = await handler.fetch(request, {
    authInfo: withTenant({ token: "offline-stand-in", clientId: "offline", scopes: who.scopes }, tenant),
  } as Parameters<typeof handler.fetch>[1]);
  const text = await response.text();
  const data = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? (text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).at(-1) ?? "{}")
    : text || "{}";
  return { status: response.status, challenge: response.headers.get("www-authenticate"), body: JSON.parse(data) as Rpc["body"] };
}

function expectScopeRefusal(r: Rpc, scope: string) {
  expect(r.status).toBe(403);
  expect(r.challenge).toContain('error="insufficient_scope"');
  expect(r.challenge).toContain(`scope="${scope}"`);
}

function expectPastScopeCheck(r: Rpc) {
  expect(r.status).toBe(200);
  expect(r.challenge).toBeNull();
}

describe("scope rules (pure functions)", () => {
  it("a member may hold read and write; only an admin may hold admin", () => {
    expect(eligibleScopes("member")).toEqual([SCOPE_READ, SCOPE_WRITE]);
    expect(eligibleScopes("admin")).toEqual(ALL_STOCKROOM);
    expect(ineligibleScopes(ALL_STOCKROOM, "member")).toEqual([SCOPE_ADMIN]);
    expect(ineligibleScopes(ALL_STOCKROOM, "admin")).toEqual([]);
  });

  it("consent grants only requested, role-eligible scopes and never adds one", () => {
    expect(grantableScopes(["offline_access", ...ALL_STOCKROOM], "member")).toEqual(["offline_access", SCOPE_READ, SCOPE_WRITE]);
    expect(grantableScopes(["offline_access", ...ALL_STOCKROOM], "admin")).toEqual(["offline_access", ...ALL_STOCKROOM]);
    // Nothing requested beyond read: an admin still gets only read.
    expect(grantableScopes([SCOPE_READ], "admin")).toEqual([SCOPE_READ]);
    expect(grantableScopes(["openid"], "admin")).toEqual(["openid"]);
    expect(grantableScopes([SCOPE_ADMIN], "member")).toEqual([]);
  });

  it("an admin demoted after connecting loses stockroom:admin on the next request", () => {
    expect(effectiveScopes(ALL_STOCKROOM, "admin")).toEqual(ALL_STOCKROOM);
    expect(effectiveScopes(ALL_STOCKROOM, "member")).toEqual([SCOPE_READ, SCOPE_WRITE]);
  });

  it("a request that names no scope defaults to read only, never write or admin", () => {
    expect(NO_SCOPE_DEFAULT).toContain(SCOPE_READ);
    expect(NO_SCOPE_DEFAULT).not.toContain(SCOPE_WRITE);
    expect(NO_SCOPE_DEFAULT).not.toContain(SCOPE_ADMIN);
    expect(NO_SCOPE_DEFAULT).toContain("offline_access");
  });

  it("the server knows exactly the sign-in scopes and the three Stockroom scopes", () => {
    expect([...ALL_SCOPES].sort()).toEqual(["email", "offline_access", "openid", "profile", ...ALL_STOCKROOM].sort());
    expect(CHALLENGE_SCOPES).toEqual(ALL_SCOPES);
  });

  it("parses a scope claim and treats anything else as no scopes", () => {
    expect(parseScopeClaim("openid  stockroom:read")).toEqual(["openid", SCOPE_READ]);
    expect(parseScopeClaim(undefined)).toEqual([]);
    expect(parseScopeClaim(["stockroom:admin"])).toEqual([]);
  });

  it("fails closed: an unlisted tool needs admin, an unlisted method needs read", () => {
    expect(requiredScope({ method: "tools/call", params: { name: "some_future_tool" } })).toBe(SCOPE_ADMIN);
    expect(requiredScope({ method: "tools/call", params: {} })).toBe(SCOPE_ADMIN);
    expect(requiredScope({ method: "completion/complete", params: {} })).toBe(SCOPE_READ);
    expect(requiredScope({ method: "tools/list", params: {} })).toBeNull();
    expect(requiredScope({ method: "tasks/cancel", params: {} })).toBe(SCOPE_WRITE);
    expect(METHOD_SCOPES["events/poll"]).toBe(SCOPE_READ);
  });
});

describe("every tool has a documented scope", () => {
  it("TOOL_SCOPES lists exactly the 28 registered tools: 14 read, 6 write, 8 admin", async () => {
    const r = await rpc("tools/list", {}, { role: "member", scopes: [] });
    expect(r.status).toBe(200);
    const names = ((r.body.result?.tools ?? []) as { name: string }[]).map((t) => t.name).sort();
    expect(names).toEqual(Object.keys(TOOL_SCOPES).sort());
    const count = (scope: string) => Object.values(TOOL_SCOPES).filter((s) => s === scope).length;
    expect([count(SCOPE_READ), count(SCOPE_WRITE), count(SCOPE_ADMIN)]).toEqual([14, 6, 8]);
  });
});

describe("scope enforcement at /mcp (stand-in tenant)", () => {
  it("discovery needs no scope: a token with none can still list the tools", async () => {
    expectPastScopeCheck(await rpc("tools/list", {}, { role: "member", scopes: [] }));
    expectPastScopeCheck(await rpc("server/discover", {}, { role: "member", scopes: [] }));
  });

  it("a token without stockroom:read is refused a read tool with 403 naming the scope", async () => {
    expectScopeRefusal(await rpc("tools/call", { name: "list_orders", arguments: {} }, { role: "member", scopes: ["openid"] }), SCOPE_READ);
  });

  it("a read-only token is refused a write tool; read and write passes the scope check", async () => {
    // Invalid arguments: past the scope check, the call stops at validation and writes nothing.
    const args = { name: "create_order", arguments: { not: "valid" } };
    expectScopeRefusal(await rpc("tools/call", args, { role: "member", scopes: [SCOPE_READ] }), SCOPE_WRITE);
    const allowed = await rpc("tools/call", args, { role: "member", scopes: MEMBER_SCOPES });
    expectPastScopeCheck(allowed);
    expect(allowed.body.result?.isError ?? allowed.body.error !== undefined).toBe(true);
  });

  it("an admin whose token lacks stockroom:admin is refused an admin tool and told which scope to ask for", async () => {
    const args = { name: "remove_member", arguments: { email: "not-an-email" } };
    expectScopeRefusal(await rpc("tools/call", args, { role: "admin", scopes: MEMBER_SCOPES }), SCOPE_ADMIN);
    expectPastScopeCheck(await rpc("tools/call", args, { role: "admin", scopes: ALL_STOCKROOM }));
  });

  it("a member calling an admin tool gets no futile challenge: the tool's own role check refuses it", async () => {
    // A member can never hold stockroom:admin, so asking them to reconnect for it could not help.
    const r = await rpc("tools/call", { name: "remove_member", arguments: { email: "someone@example.com" } }, { role: "member", scopes: MEMBER_SCOPES, userId: "scopeMemberRole" });
    expectPastScopeCheck(r);
    expect(r.body.result?.isError).toBe(true);
    expect(r.body.result?.content?.[0]?.text).toContain("only company admins");
  });

  it("Tasks methods need read (tasks/get) and write (tasks/cancel, tasks/update)", async () => {
    const taskId = `RPT-${"AB".repeat(16)}`;
    expectScopeRefusal(await rpc("tasks/get", { taskId }, { role: "member", scopes: [] }), SCOPE_READ);
    expectScopeRefusal(await rpc("tasks/cancel", { taskId }, { role: "member", scopes: [SCOPE_READ] }), SCOPE_WRITE);
    expectScopeRefusal(await rpc("tasks/update", { taskId }, { role: "member", scopes: [SCOPE_READ] }), SCOPE_WRITE);
  });

  it("Events, skills and screens need stockroom:read", async () => {
    expectScopeRefusal(await rpc("events/list", {}, { role: "member", scopes: [] }), SCOPE_READ);
    expectScopeRefusal(await rpc("events/poll", { name: "order.created" }, { role: "member", scopes: [] }), SCOPE_READ);
    expectScopeRefusal(await rpc("skills/list", {}, { role: "member", scopes: [] }), SCOPE_READ);
    expectScopeRefusal(await rpc("resources/read", { uri: "ui://stockroom/orders-table.html" }, { role: "member", scopes: [] }), SCOPE_READ);
    expectPastScopeCheck(await rpc("events/list", {}, { role: "member", scopes: [SCOPE_READ] }));
  });

  it("the legacy (2025-era) transport enforces the same scopes", async () => {
    const r = await rpc("tools/call", { name: "create_order", arguments: { not: "valid" } }, { role: "member", scopes: [SCOPE_READ] }, "legacy");
    expectScopeRefusal(r, SCOPE_WRITE);
  });
});
