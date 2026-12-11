import { exports } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import { TASKS_EXTENSION } from "../../src/reports/task-view";
import { createServer } from "../../src/server";
import { withTenant, type Tenant } from "../../src/tenant";

// Step 14: the Tasks protocol checks that need no database (npm run test:state, and CI).
//
// STAND-INS, said plainly:
//   - the tenant is a fixed stand-in passed straight to the MCP handler, the way src/index.ts
//     passes the one it resolves from a verified token. Sign-in and membership are NOT exercised
//     here (except the 401 test, which goes through the real Worker with no token);
//   - both Hyperdrive bindings point at an address nothing listens on, so anything that reaches
//     Neon fails like a database outage. These tests only check what is decided BEFORE the
//     database: which requests may use Tasks at all, how a malformed task ID is refused, and that
//     a client without Tasks never gets a task handle.
// Everything about real tasks (ownership, cross-company refusal, confirmation, cancel and its
// Workflow termination, expiry) is in test/reports/report-tasks.test.ts, against step-16-test.

const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";
const handler = createMcpHandler(createServer, { route: "/mcp" });
const tenant: Tenant = { userId: "offlineUser1", orgId: "offlineOrg1", role: "member", tier: "shared", database: "HYPERDRIVE", requestId: "req-offline-tasks" };
const VALID_ID = `RPT-${"AB".repeat(16)}`;

type Rpc = { status: number; body: { result?: Record<string, unknown> & { isError?: boolean; content?: { text?: string }[] }; error?: { code: number; message: string } } };

let nextId = 1;
async function rpc(method: string, params: Record<string, unknown>, opts: { tasks?: boolean; era?: "modern" | "legacy"; mcpName?: string } = {}): Promise<Rpc> {
  const era = opts.era ?? "modern";
  const tasks = opts.tasks ?? true;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": era === "modern" ? MODERN : LEGACY,
    Host: "localhost",
  };
  if (era === "modern") headers["Mcp-Method"] = method;
  const name = opts.mcpName ?? (typeof params.taskId === "string" ? params.taskId : typeof params.name === "string" ? params.name : typeof params.uri === "string" ? params.uri : undefined);
  if (era === "modern" && name !== undefined) headers["Mcp-Name"] = name;
  const capabilities = tasks ? { extensions: { [TASKS_EXTENSION]: {} } } : {};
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

describe("Tasks: what the server advertises (stand-in tenant)", () => {
  it("server/discover lists the Tasks extension next to MCP Apps", async () => {
    const r = await rpc("server/discover", {});
    const extensions = (r.body.result?.capabilities as { extensions?: Record<string, unknown> } | undefined)?.extensions ?? {};
    expect(Object.keys(extensions)).toContain(TASKS_EXTENSION);
    expect(Object.keys(extensions)).toContain("io.modelcontextprotocol/ui");
  });

  it("lists generate_sales_report, linked to the TaskStatus screen, next to the step 13 fallback tools", async () => {
    const r = await rpc("tools/list", {});
    const tools = (r.body.result?.tools ?? []) as { name: string; _meta?: { ui?: { resourceUri?: string } }; inputSchema: { properties?: Record<string, unknown> } }[];
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["generate_sales_report", "start_sales_report", "get_report_status", "approve_report"]));
    const generate = tools.find((t) => t.name === "generate_sales_report");
    expect(generate?._meta?.ui?.resourceUri).toBe("ui://stockroom/task-status.html");
    expect(Object.keys(generate?.inputSchema.properties ?? {}).sort()).toEqual(["confirm_large_report", "months", "year"]);
  });

  it("serves the TaskStatus page as a self-contained MCP Apps resource", async () => {
    const r = await rpc("resources/read", { uri: "ui://stockroom/task-status.html" });
    const contents = (r.body.result?.contents ?? []) as { mimeType: string; text: string }[];
    expect(contents[0]?.mimeType).toBe("text/html;profile=mcp-app");
    expect(contents[0]?.text).toContain("<div id=\"root\">");
    expect(contents[0]?.text).not.toMatch(/<script[^>]+\bsrc=/i);
  });
});

describe("Tasks: who may use them at all (decided before the database)", () => {
  for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
    it(`${method} without the Tasks capability is refused with -32021`, async () => {
      const r = await rpc(method, { taskId: VALID_ID, ...(method === "tasks/update" ? { inputResponses: {} } : {}) }, { tasks: false });
      expect(r.body.error?.code).toBe(-32021);
    });
  }

  it("a 2025-era request that names Tasks in _meta still cannot use tasks/get", async () => {
    const r = await rpc("tasks/get", { taskId: VALID_ID }, { era: "legacy", tasks: true });
    expect(r.body.result).toBeUndefined();
    expect(r.body.error).toBeDefined();
    expect(r.body.error?.code).not.toBe(-32602); // never reaches the task lookup
  });

  it("a malformed task ID gets the uniform 'Task not found' (-32602) from get, update and cancel, without touching the database", async () => {
    // With the database down, any lookup would answer -32603 instead: so these never looked.
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      for (const taskId of ["RPT-0000000000000001", "rpt-" + "ab".repeat(16), "../../etc", ""]) {
        const r = await rpc(method, { taskId, ...(method === "tasks/update" ? { inputResponses: { "confirm-size-1": { action: "accept", content: { confirm: true } } } } : {}) }, { mcpName: taskId || "x" });
        if (taskId === "") continue; // an empty Mcp-Name can't mirror an empty ID; the SDK refuses the header first
        expect({ method, taskId, error: r.body.error }).toEqual({ method, taskId, error: { code: -32602, message: "Failed to retrieve task: Task not found" } });
      }
    }
  });

  it("a well-formed ID while the database is down is an internal error that says nothing about the database", async () => {
    const r = await rpc("tasks/get", { taskId: VALID_ID });
    expect(r.body.error?.code).toBe(-32603);
    expect(r.body.error?.message).toBe("The task could not be read just now. Try again in a moment.");
  });

  it("the SDK refuses a tasks/get whose Mcp-Name header does not mirror the task ID (-32020)", async () => {
    const r = await rpc("tasks/get", { taskId: VALID_ID }, { mcpName: `RPT-${"CD".repeat(16)}` });
    expect(r.status).toBe(400);
    expect(r.body.error?.code).toBe(-32020);
  });
});

describe("generate_sales_report never returns a task handle to a client that cannot use it", () => {
  const call = (opts: { tasks: boolean; era: "modern" | "legacy" }, args: Record<string, unknown> = { year: 2026 }) =>
    rpc("tools/call", { name: "generate_sales_report", arguments: args }, opts);

  it("a 2026-07-28 client without Tasks gets a plain tool result (here: the database-down error)", async () => {
    const r = await call({ tasks: false, era: "modern" });
    expect(r.body.result?.resultType).not.toBe("task");
    expect(r.body.result?.taskId).toBeUndefined();
    expect(r.body.result?.isError).toBe(true);
    expect(r.body.result?.content?.[0]?.text).toContain("could not answer just now");
  });

  it("a 2025-era client that names Tasks in _meta gets a plain tool result too", async () => {
    const r = await call({ tasks: true, era: "legacy" });
    expect(r.body.error).toBeUndefined();
    expect(r.body.result?.resultType).not.toBe("task");
    expect(r.body.result?.taskId).toBeUndefined();
    expect(Array.isArray(r.body.result?.content)).toBe(true);
  });

  it("without Tasks, a report over 12 months starts nothing until the user confirms (the two-call fallback)", async () => {
    const r = await call({ tasks: false, era: "modern" }, { year: 2026, months: 18 });
    expect(r.body.result?.isError ?? false).toBe(false);
    expect(r.body.result?.structuredContent).toEqual({ status: "confirmation_needed", year: 2026, months: 18 });
    expect(r.body.result?.content?.[0]?.text).toContain("confirm_large_report: true");
  });

  it("refuses months outside 1 to 24 before starting anything", async () => {
    for (const months of [0, 25, 1.5]) {
      const r = await call({ tasks: true, era: "modern" }, { year: 2026, months });
      const refused = r.body.error !== undefined || r.body.result?.isError === true;
      expect({ months, refused }).toEqual({ months, refused: true });
    }
  });
});

describe("tasks need a signed-in caller (the real Worker)", () => {
  it("tasks/get with no token is 401, before any MCP handling", async () => {
    const response = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": MODERN, "Mcp-Method": "tasks/get", "Mcp-Name": VALID_ID, Host: "localhost" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { taskId: VALID_ID } }),
    });
    expect(response.status).toBe(401);
  });
});
