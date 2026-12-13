import { applyD1Migrations, env, runInDurableObject, SELF } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE } from "../../src/auth/scopes";
import { createServerWith } from "../../src/server";
import { userStateFor, type BrowserApproval, type UserState } from "../../src/state/user-state";
import { withTenant, type Tenant } from "../../src/tenant";

// Step 16 (issue #35): the browser-approval fallback extended from clear_draft to the other five
// destructive tools, checked with no Neon.
//
// REAL here: Better Auth sign-up through the Worker (SELF) and its session cookie, the local D1
// sign-in database (memberships, which remove_member reads and deletes), the /api/approvals API and
// each user's real UserState (approvals, import watches).
// STAND-INS, said plainly: the MCP calls use a stand-in token, and the caller's role is the one in the
// stand-in tenant (in the Worker it is read from D1 on every request, so a demotion is passed in here
// as a new tenant); audit entries are dropped; the "client" is this test. bulk_import_orders stops at
// its first Neon write (the database is unreachable offline). approve_report, add_policy_document and
// update_company_playbook read Neon BEFORE they ask, so offline they never reach the approval: their
// end-to-end flow needs step-16-test (SECURITY.md 6.2, Pending).

const ORIGIN = env.BETTER_AUTH_URL; // http://localhost in vitest.offline.config.ts
const MODERN = "2026-07-28";
const ALL = [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN];

interface User {
  userId: string;
  orgId: string;
  email: string;
  cookie: string;
  tenant: Tenant;
}

let seq = 0;
async function signUp(): Promise<User> {
  seq += 1;
  const email = `five${seq}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const response = await SELF.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ name: `Five ${seq}`, email, password: "correct-horse-battery-staple" }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { user: { id: string } };
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const member = await env.DB.prepare('SELECT "organizationId" AS org FROM "member" WHERE "userId" = ?1').bind(body.user.id).first<{ org: string }>();
  const orgId = member!.org;
  const tenant: Tenant = { userId: body.user.id, orgId, role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: `req-five-${seq}` };
  return { userId: body.user.id, orgId, email, cookie, tenant };
}

/** Adds `who` to `orgId` with `role`; returns the new member row's id. */
async function addMember(orgId: string, who: User, role: "member" | "admin" = "member"): Promise<string> {
  const id = `mem-${crypto.randomUUID()}`;
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(id, orgId, who.userId, role, new Date().toISOString())
    .run();
  return id;
}
const membershipOf = (orgId: string, who: User) =>
  env.DB.prepare('SELECT "id" AS id FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(orgId, who.userId).first<{ id: string }>();

interface ToolResult {
  isError?: boolean;
  resultType?: string;
  content?: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

let nextId = 1;
async function rpc(who: Tenant, method: string, params: Record<string, unknown>, form = false): Promise<{ result?: Record<string, unknown> }> {
  const handler = createMcpHandler(createServerWith({ audit: async () => undefined }), { route: "/mcp" });
  const meta = {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-16-five", version: "0.1.0" },
    "io.modelcontextprotocol/clientCapabilities": form ? { elicitation: { form: {} } } : {},
  };
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MODERN,
    "Mcp-Method": method,
    Host: "localhost",
  };
  if (typeof params.name === "string") headers["Mcp-Name"] = params.name;
  const response = await handler.fetch(
    new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: meta } }) }),
    { authInfo: withTenant({ token: "offline-stand-in", clientId: "offline", scopes: ALL }, who) } as Parameters<typeof handler.fetch>[1],
  );
  const text = await response.text();
  const data = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? (text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).at(-1) ?? "{}")
    : text || "{}";
  return JSON.parse(data) as { result?: Record<string, unknown> };
}
async function call(who: Tenant, tool: string, args: Record<string, unknown>, form = false): Promise<ToolResult> {
  return ((await rpc(who, "tools/call", { name: tool, arguments: args }, form)).result ?? {}) as ToolResult;
}
const textOf = (r: ToolResult) => r.content?.[0]?.text ?? "";

/** The first call of the fallback: the link's id and the sealed token. */
async function firstCall(who: Tenant, tool: string, args: Record<string, unknown>) {
  const r = await call(who, tool, args);
  expect(r.isError).not.toBe(true);
  expect(textOf(r)).toMatch(/^Approval needed: /);
  const url = String(r.structuredContent?.approval_url ?? "");
  const token = String(r.structuredContent?.confirmation ?? "");
  expect(token).toMatch(/^v1\./);
  return { r, id: new URL(url).searchParams.get("id") ?? "", token };
}

/** The signed-in person's page: show or decide the approval. */
function page(who: User, id: string, decide?: { typed: string }) {
  const headers: Record<string, string> = { Accept: "application/json", Cookie: who.cookie };
  if (decide !== undefined) Object.assign(headers, { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" });
  return SELF.fetch(`${ORIGIN}/api/approvals/${id}`, {
    method: decide === undefined ? "GET" : "POST",
    headers,
    body: decide === undefined ? undefined : JSON.stringify({ decision: "approve", typed: decide.typed }),
  });
}
async function approvalOf(who: Tenant, id: string): Promise<BrowserApproval | undefined> {
  return runInDurableObject(userStateFor(who), async (_: UserState, state) => (await state.storage.get<Record<string, BrowserApproval>>("approvals"))?.[id]);
}
const approvalCount = (who: Tenant) =>
  runInDurableObject(userStateFor(who), async (_: UserState, state) => Object.keys((await state.storage.get<Record<string, unknown>>("approvals")) ?? {}).length);
const watches = (who: Tenant) =>
  runInDurableObject(userStateFor(who), async (_: UserState, state) => Object.keys((await state.storage.get<Record<string, unknown>>("import-watches")) ?? {}));

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("remove_member through the browser approval", () => {
  it("first call removes no one; after the admin approves with the member's email, exactly that member is removed, once", async () => {
    const alice = await signUp();
    const bob = await signUp();
    await addMember(alice.orgId, bob);
    const { r, id, token } = await firstCall(alice.tenant, "remove_member", { email: bob.email });
    expect(r.structuredContent).toMatchObject({ status: "approval_needed", email: bob.email });
    expect(await membershipOf(alice.orgId, bob)).not.toBeNull();
    // Sent straight back by a model: nothing.
    expect(textOf(await call(alice.tenant, "remove_member", { email: bob.email, confirmation: token }))).toMatch(/^Not confirmed: the user has not approved it in the browser yet/);
    expect(await membershipOf(alice.orgId, bob)).not.toBeNull();
    // The page names the tool and asks for the member's email.
    expect(await (await page(alice, id)).json()).toMatchObject({ tool: "remove_member", word: bob.email, status: "pending" });
    expect((await page(alice, id, { typed: "REMOVE" })).status).toBe(422);
    expect((await page(alice, id, { typed: bob.email.toUpperCase() })).status).toBe(200);
    const removed = await call(alice.tenant, "remove_member", { email: bob.email, confirmation: token });
    expect(removed.structuredContent).toMatchObject({ status: "removed", email: bob.email });
    expect(await membershipOf(alice.orgId, bob)).toBeNull();
    expect((await approvalOf(alice.tenant, id))?.status).toBe("used");
    // Bob joins again; the old token can't remove him a second time.
    await addMember(alice.orgId, bob);
    expect(textOf(await call(alice.tenant, "remove_member", { email: bob.email, confirmation: token }))).toMatch(/^Not confirmed:/);
    expect(await membershipOf(alice.orgId, bob)).not.toBeNull();
  });

  it("an admin demoted after approving: the second call is refused by the current role, and the approval is not used", async () => {
    const alice = await signUp();
    const bob = await signUp();
    await addMember(alice.orgId, bob);
    const { id, token } = await firstCall(alice.tenant, "remove_member", { email: bob.email });
    expect((await page(alice, id, { typed: bob.email })).status).toBe(200);
    const demoted: Tenant = { ...alice.tenant, role: "member" };
    expect(textOf(await call(demoted, "remove_member", { email: bob.email, confirmation: token }))).toMatch(/^403 Forbidden:/);
    expect(await membershipOf(alice.orgId, bob)).not.toBeNull();
    expect((await approvalOf(alice.tenant, id))?.status).toBe("approved");
  });

  it("the target changed after approval (the email now has a new membership): refused, the new membership is kept", async () => {
    const alice = await signUp();
    const bob = await signUp();
    await addMember(alice.orgId, bob);
    const { id, token } = await firstCall(alice.tenant, "remove_member", { email: bob.email });
    expect((await page(alice, id, { typed: bob.email })).status).toBe(200);
    await env.DB.prepare('DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(alice.orgId, bob.userId).run();
    const rejoined = await addMember(alice.orgId, bob, "admin");
    expect(textOf(await call(alice.tenant, "remove_member", { email: bob.email, confirmation: token }))).toMatch(/^Not confirmed: the details changed/);
    expect((await membershipOf(alice.orgId, bob))?.id).toBe(rejoined);
  });

  it("a client with the form still gets the native typed confirmation, not a link", async () => {
    const alice = await signUp();
    const bob = await signUp();
    await addMember(alice.orgId, bob);
    const r = await call(alice.tenant, "remove_member", { email: bob.email }, true);
    expect(r.resultType).toBe("input_required");
    expect(await approvalCount(alice.tenant)).toBe(0);
    expect(await membershipOf(alice.orgId, bob)).not.toBeNull();
  });
});

describe("bulk_import_orders through the browser approval", () => {
  const CSV = "order_ref,order_date,customer,product,quantity\nR-1,2026-01-15,Acme,Widget,2\nR-2,2026-01-16,Acme,Gadget,1";

  it("first call registers and queues nothing; after approval it starts once (here it stops at the unreachable database)", async () => {
    const alice = await signUp();
    const send = vi.spyOn(env.ORDER_IMPORTS, "send");
    const sendBatch = vi.spyOn(env.ORDER_IMPORTS, "sendBatch");
    const { r, id, token } = await firstCall(alice.tenant, "bulk_import_orders", { csv: CSV });
    expect(r.structuredContent).toMatchObject({ status: "approval_needed", total_rows: 2, queued_rows: 0, rejected_rows: 0, batches: 0 });
    expect(r.structuredContent?.import_id).toBeUndefined();
    expect(textOf(r)).not.toContain("Widget"); // no CSV content in the summary
    expect(await watches(alice.tenant)).toEqual([]);
    expect(textOf(await call(alice.tenant, "bulk_import_orders", { csv: CSV, confirmation: token }))).toMatch(/^Not confirmed: the user has not approved it in the browser yet/);
    expect(await watches(alice.tenant)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
    expect(await (await page(alice, id)).json()).toMatchObject({ tool: "bulk_import_orders", word: "IMPORT" });
    expect((await page(alice, id, { typed: "import" })).status).toBe(200);
    const started = await call(alice.tenant, "bulk_import_orders", { csv: CSV, confirmation: token });
    expect(textOf(started)).not.toMatch(/^Not confirmed/);
    expect(await watches(alice.tenant)).toHaveLength(1); // past the approval, at the first write
    expect((await approvalOf(alice.tenant, id))?.status).toBe("used");
    expect(textOf(await call(alice.tenant, "bulk_import_orders", { csv: CSV, confirmation: token }))).toMatch(/^Not confirmed: that approval was already used/);
    expect(await watches(alice.tenant)).toHaveLength(1);
  });

  it("a demoted admin, or a changed CSV, after approval: refused, nothing registered, the approval not used", async () => {
    const alice = await signUp();
    const { id, token } = await firstCall(alice.tenant, "bulk_import_orders", { csv: CSV });
    expect((await page(alice, id, { typed: "IMPORT" })).status).toBe(200);
    expect(textOf(await call({ ...alice.tenant, role: "member" }, "bulk_import_orders", { csv: CSV, confirmation: token }))).toMatch(/^403 Forbidden:/);
    const changed = CSV.replace("Acme,Gadget,1", "Acme,Gadget,100");
    expect(textOf(await call(alice.tenant, "bulk_import_orders", { csv: changed, confirmation: token }))).toMatch(/^Not confirmed: the details changed/);
    expect(await watches(alice.tenant)).toEqual([]);
    expect((await approvalOf(alice.tenant, id))?.status).toBe("approved");
  });
});

describe("an approval works only for the tool and target it was given for", () => {
  it("an approved remove_member token removes no other member, and starts no import", async () => {
    const alice = await signUp();
    const bob = await signUp();
    const carol = await signUp();
    await addMember(alice.orgId, bob);
    await addMember(alice.orgId, carol);
    const send = vi.spyOn(env.ORDER_IMPORTS, "send");
    const sendBatch = vi.spyOn(env.ORDER_IMPORTS, "sendBatch");
    const { id, token } = await firstCall(alice.tenant, "remove_member", { email: bob.email });
    expect((await page(alice, id, { typed: bob.email })).status).toBe(200);

    // Another target, same tool: Carol stays.
    expect(textOf(await call(alice.tenant, "remove_member", { email: carol.email, confirmation: token }))).toMatch(/^Not confirmed:/);
    expect(await membershipOf(alice.orgId, carol)).not.toBeNull();
    // Another tool: nothing registered or queued.
    const csv = "order_ref,order_date,customer,product,quantity\nX-1,2026-01-15,Acme,Widget,2";
    expect(textOf(await call(alice.tenant, "bulk_import_orders", { csv, confirmation: token }))).toMatch(/^Not confirmed:/);
    expect(await watches(alice.tenant)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
    // Bob, the member the approval names, is still there: none of the above used it on him.
    expect(await membershipOf(alice.orgId, bob)).not.toBeNull();
  });
});

describe("approve_report, add_policy_document, update_company_playbook (Neon-reading; offline checks only)", () => {
  const CALLS: [string, Record<string, unknown>][] = [
    ["approve_report", { run_id: "RPT-0123456789ABCDEF0123456789ABCDEF" }],
    ["add_policy_document", { document_id: "delivery-rules", title: "Delivery rules", text: "1. Deliver on weekdays only." }],
    ["update_company_playbook", { monthly_sales_target: 1000, product_terms: [], signoff_steps: [] }],
  ];

  it("a member is refused by the role check first; no approval is created", async () => {
    const alice = await signUp();
    for (const [tool, args] of CALLS) {
      expect(textOf(await call({ ...alice.tenant, role: "member" }, tool, args))).toMatch(/^403 Forbidden:/);
    }
    expect(await approvalCount(alice.tenant)).toBe(0);
  });

  it("an admin's first call reads Neon BEFORE asking: offline it stops there, and no approval is created", async () => {
    const alice = await signUp();
    for (const [tool, args] of CALLS) {
      const r = await call(alice.tenant, tool, args);
      expect(r.isError).toBe(true);
      expect(textOf(r)).not.toMatch(/^Approval needed/);
    }
    expect(await approvalCount(alice.tenant)).toBe(0);
  });
});

describe("all five tools advertise the fallback", () => {
  // The fields each tool fills while an approval is waiting (its `unchanged` result): the SDK checks
  // a non-error result against the output schema, so every required field must be among them.
  const PENDING_FIELDS: Record<string, string[]> = {
    remove_member: ["status", "email"],
    bulk_import_orders: ["status", "total_rows", "queued_rows", "rejected_rows", "batches"],
    approve_report: ["run_id", "approval_sent"],
    add_policy_document: ["document_id", "title", "replaced"],
    // The current playbook, unchanged, plus its skill's URI and digest.
    update_company_playbook: ["monthly_sales_target", "product_terms", "signoff_steps", "revision", "updated_at", "skill_uri", "skill_digest"],
  };

  it("an optional confirmation input, the pending output fields, and a description that names the browser approval", async () => {
    const alice = await signUp();
    const listed = (await rpc(alice.tenant, "tools/list", {})).result?.tools as {
      name: string;
      description: string;
      inputSchema: { properties: Record<string, unknown>; required?: string[] };
      outputSchema: { properties: Record<string, unknown>; required?: string[] };
    }[];
    for (const [name, fields] of Object.entries(PENDING_FIELDS)) {
      const tool = listed.find((t) => t.name === name)!;
      expect(tool, name).toBeDefined();
      expect(Object.keys(tool.inputSchema.properties), name).toContain("confirmation");
      expect(tool.inputSchema.required ?? [], name).not.toContain("confirmation");
      for (const key of ["approval_url", "confirmation", "approval_expires_at"]) expect(Object.keys(tool.outputSchema.properties), name).toContain(key);
      for (const required of tool.outputSchema.required ?? []) expect(fields, `${name}.${required}`).toContain(required);
      expect(tool.description, name).toMatch(/browser approval page/);
      expect(tool.description, name).toMatch(/Never approve on the user's behalf/);
    }
  });
});
