import { env, runInDurableObject } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE } from "../../src/auth/scopes";
import { createServerWith } from "../../src/server";
import { userStateFor, type UserState } from "../../src/state/user-state";
import { withTenant, type Tenant } from "../../src/tenant";

// Step 16: secrets never reach a log line or a response (SECURITY.md, section 11), with no database.
//
// Known sentinel values are in play: the two secret bindings (test-only values from
// vitest.offline.config.ts), a bearer token, the local database connection string Hyperdrive is
// given here (its password included), and a user ID. The calls below go down error paths on
// purpose: the database is unreachable, so every database tool fails; plus a tampered
// confirmation, an unknown tool, bad input, a missing scope and unknown tasks. Every console line
// and every response body and header is captured and searched for the sentinels.
// STAND-IN: the token is handed to the handler as verified auth info (no OAuth); a real token's
// path through Better Auth is not exercised here.

const MODERN = "2026-07-28";
const BEARER = "sentinel-bearer-token-6f1c0e9a7b2d4c58a3e1";
const CONNECTION_PASSWORD = "offline:offline@127.0.0.1:9"; // the user:password@host the Hyperdrive binding is given offline
const who: Tenant = { userId: "secretScanUser1", orgId: "secretScanOrg1", role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: "req-secret-scan" };

const captured: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
});

function captureConsole() {
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      captured.push(args.map((a) => (typeof a === "string" ? a : safeStringify(a))).join(" "));
    });
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, (_k, v) => (v instanceof Error ? { name: v.name, message: v.message, stack: v.stack, code: (v as { code?: unknown }).code } : v));
  } catch {
    return String(value);
  }
}

let nextId = 1;
async function rpc(method: string, params: Record<string, unknown>, scopes = [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN]): Promise<string> {
  const handler = createMcpHandler(createServerWith({ audit: async () => undefined }), { route: "/mcp" });
  const meta = {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-16-secrets", version: "0.1.0" },
    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  };
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MODERN,
    "Mcp-Method": method,
    Host: "localhost",
    Authorization: `Bearer ${BEARER}`,
  };
  const name = typeof params.name === "string" ? params.name : typeof params.taskId === "string" ? params.taskId : undefined;
  if (name !== undefined) headers["Mcp-Name"] = name;
  const response = await handler.fetch(
    new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: meta } }) }),
    { authInfo: withTenant({ token: BEARER, clientId: "offline", scopes }, who) } as Parameters<typeof handler.fetch>[1],
  );
  return `${[...response.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${await response.text()}`;
}

describe("no secret in any log line or response, down the error paths", () => {
  it("the secret bindings, the bearer token and the database connection string never appear", async () => {
    const sentinels = {
      BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
      REQUEST_STATE_HMAC_KEY: env.REQUEST_STATE_HMAC_KEY as string,
      bearer: BEARER,
      connection: CONNECTION_PASSWORD,
    };
    for (const [name, value] of Object.entries(sentinels)) expect(value, name).toMatch(/.{20,}/); // real, long sentinels

    // Fresh limits, so the calls reach their error paths rather than the rate limit.
    await runInDurableObject(userStateFor(who), async (_: UserState, state) => {
      await state.storage.deleteAll();
    });
    captureConsole();
    const responses: string[] = [];
    const calls: [string, Record<string, unknown>, string[]?][] = [
      ["tools/call", { name: "list_orders", arguments: {} }],
      ["tools/call", { name: "get_sales_summary", arguments: { group_by: "month" } }],
      ["tools/call", { name: "describe_schema", arguments: {} }],
      ["tools/call", { name: "create_order", arguments: { customer: "Acme", items: [{ product: "Widget", quantity: 1 }] } }],
      ["tools/call", { name: "update_company_settings", arguments: { currency: "USD" } }],
      ["tools/call", { name: "approve_report", arguments: { run_id: "00000000-0000-4000-8000-000000000000" } }],
      ["tools/call", { name: "add_policy_document", arguments: { document_id: "delivery-rules", title: "Delivery", text: "Rule one." } }],
      ["tools/call", { name: "get_import_status", arguments: {} }],
      ["tools/call", { name: "search_sales_policy", arguments: { question: "What is the delivery rule?" } }],
      ["tools/call", { name: "list_my_companies", arguments: {} }],
      ["tools/call", { name: "clear_draft", arguments: {}, requestState: "v1.tampered.state", inputResponses: { confirm: { action: "accept", content: { confirm_text: "DISCARD" } } } }],
      ["tools/call", { name: "no_such_tool", arguments: {} }],
      ["tools/call", { name: "list_orders", arguments: { page_size: "lots" } }],
      ["tools/call", { name: "remove_member", arguments: { email: "a@example.com" } }, [SCOPE_READ]],
      ["tasks/get", { taskId: "00000000-0000-4000-8000-000000000000" }],
      ["events/list", {}],
      ["resources/read", { uri: "ui://stockroom/no-such-screen" }],
    ];
    for (const [method, params, scopes] of calls) responses.push(await rpc(method, params, scopes));

    expect(captured.length).toBeGreaterThan(3); // the error paths did log
    const everything = { logs: captured.join("\n"), responses: responses.join("\n") };
    for (const [where, text] of Object.entries(everything)) {
      for (const [name, value] of Object.entries(sentinels)) expect(text.includes(value), `${name} in ${where}`).toBe(false);
      expect(/postgres(ql)?:\/\//i.test(text), `a connection string in ${where}`).toBe(false);
    }
    // Error messages stay out of the logs too: the database's own wording is never logged.
    expect(everything.logs).not.toMatch(/ECONNREFUSED 127|connect ECONNREFUSED|password authentication/i);
  });
});
