import { applyD1Migrations, env, runInDurableObject, SELF } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type AuditEntry, type AuditSink } from "../../src/audit/log";
import { SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE } from "../../src/auth/scopes";
import { CONFIRMATION_TTL_SECONDS } from "../../src/security/confirmations";
import { createServerWith } from "../../src/server";
import { userStateFor, type BrowserApproval, type Draft, type UserState } from "../../src/state/user-state";
import { withTenant, type Tenant } from "../../src/tenant";

// Step 16 (issue #35): the two-call fallback with an authenticated browser approval, for
// clear_draft only, checked with no Neon.
//
// REAL here: Better Auth sign-up and sign-in through the Worker (SELF), its session cookie, the
// local D1 sign-in database (each user's personal company and admin membership come from the
// sign-up hook), the /api/approvals API and the user's real UserState object.
// STAND-INS, said plainly: the MCP calls use a stand-in token for the same user and company (no
// OAuth round trip), audit entries go to an in-memory sink, and the "client" is this test. It shows
// that the server acts only on a recorded browser approval; it can't show a real client or person.

const ORIGIN = env.BETTER_AUTH_URL; // http://localhost in vitest.offline.config.ts
const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";
const ALL = [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN];

interface User {
  userId: string;
  orgId: string;
  cookie: string;
  tenant: Tenant;
}

let seq = 0;
async function signUp(): Promise<User> {
  seq += 1;
  const email = `approver${seq}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const response = await SELF.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ name: `Approver ${seq}`, email, password: "correct-horse-battery-staple" }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { user: { id: string } };
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  expect(cookie).toMatch(/session_token=/);
  const member = await env.DB.prepare('SELECT "organizationId" AS org FROM "member" WHERE "userId" = ?1').bind(body.user.id).first<{ org: string }>();
  const orgId = member!.org;
  const tenant: Tenant = { userId: body.user.id, orgId, role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: `req-approval-${seq}` };
  return { userId: body.user.id, orgId, cookie, tenant };
}

interface ToolResult {
  isError?: boolean;
  resultType?: string;
  content?: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

let nextId = 1;
/** A tools/call from a client that does NOT declare form elicitation (modern), or a 2025-era one. */
async function call(who: Tenant, args: Record<string, unknown>, opts: { era?: "modern" | "legacy"; sink?: AuditSink; form?: boolean } = {}): Promise<ToolResult> {
  const handler = createMcpHandler(createServerWith({ audit: opts.sink ?? (async () => undefined) }), { route: "/mcp" });
  const era = opts.era ?? "modern";
  const capabilities = opts.form === true ? { elicitation: { form: {} } } : {};
  const meta =
    era === "modern"
      ? {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-17-approval", version: "0.1.0" },
          "io.modelcontextprotocol/clientCapabilities": capabilities,
        }
      : { "io.modelcontextprotocol/clientCapabilities": capabilities };
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": era === "modern" ? MODERN : LEGACY,
    Host: "localhost",
  };
  if (era === "modern") Object.assign(headers, { "Mcp-Method": "tools/call", "Mcp-Name": "clear_draft" });
  const response = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "clear_draft", arguments: args, _meta: meta } }),
    }),
    { authInfo: withTenant({ token: "offline-stand-in", clientId: "offline", scopes: ALL }, who) } as Parameters<typeof handler.fetch>[1],
  );
  const text = await response.text();
  const data = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? (text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).at(-1) ?? "{}")
    : text || "{}";
  return (JSON.parse(data) as { result: ToolResult }).result;
}

const textOf = (r: ToolResult) => r.content?.[0]?.text ?? "";

/** The first call: returns the approval id and the sealed token. */
async function firstCall(who: User, opts: { era?: "modern" | "legacy"; sink?: AuditSink } = {}) {
  const r = await call(who.tenant, {}, opts);
  expect(r.isError).not.toBe(true);
  expect(textOf(r)).toMatch(/^Approval needed: Discard your draft order/);
  const url = String(r.structuredContent?.approval_url ?? "");
  const token = String(r.structuredContent?.confirmation ?? "");
  const id = new URL(url).searchParams.get("id") ?? "";
  return { r, url, token, id };
}

/** The browser: GET or POST /api/approvals/<id>, as a signed-in user's page would. */
function browser(id: string, opts: { cookie?: string; method?: "GET" | "POST"; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts.cookie !== undefined) headers.Cookie = opts.cookie;
  if (opts.method === "POST") Object.assign(headers, { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" });
  Object.assign(headers, opts.headers ?? {});
  return SELF.fetch(`${ORIGIN}/api/approvals/${id}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body),
  });
}
const approve = (who: User, id: string, typed = "DISCARD") => browser(id, { cookie: who.cookie, method: "POST", body: { decision: "approve", typed } });

const DRAFT: Draft = { draftRef: "draftref-browser-1", customer: "Acme", lines: [{ product: "Widget", quantity: 3 }], createdAt: 1, updatedAt: 1 };
async function seedDraft(who: User, draft: Draft = DRAFT) {
  await runInDurableObject(userStateFor(who.tenant), async (_: UserState, state) => {
    await state.storage.put("draft", draft);
  });
}
const draftOf = (who: User) => userStateFor(who.tenant).viewDraft();
async function approvalOf(who: User, id: string): Promise<BrowserApproval | undefined> {
  return runInDurableObject(userStateFor(who.tenant), async (_: UserState, state) => (await state.storage.get<Record<string, BrowserApproval>>("approvals"))?.[id]);
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("first call: nothing changes, and the client gets a summary, a sealed token and a link", () => {
  it("a client without the form (2026-07-28 or 2025-era) gets the link; the draft is unchanged", async () => {
    const alice = await signUp();
    await seedDraft(alice);
    for (const era of ["modern", "legacy"] as const) {
      const { r, url, token, id } = await firstCall(alice, { era });
      expect(r.structuredContent?.cleared).toBe(false);
      expect(url).toBe(`${ORIGIN}/approve?id=${id}`);
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      expect(token).toMatch(/^v1\./);
      expect(textOf(r)).toContain(url);
      expect(textOf(r)).toContain(token);
      // The link carries only the id: no company, user or arguments.
      expect(url).not.toContain(alice.orgId);
      expect(url).not.toContain(alice.userId);
      expect((await approvalOf(alice, id))?.status).toBe("pending");
    }
    expect(await draftOf(alice)).toEqual(DRAFT);
  });

  it("a client WITH the form still gets the native typed confirmation, not a link", async () => {
    const alice = await signUp();
    await seedDraft(alice);
    const r = await call(alice.tenant, {}, { form: true });
    expect(r.resultType).toBe("input_required");
    expect(await draftOf(alice)).toEqual(DRAFT);
  });
});

describe("second call: clears the draft only after an authenticated browser approval, once", () => {
  it("before approval: refused; after the same user approves with the word: cleared, once", async () => {
    const alice = await signUp();
    await seedDraft(alice);
    const { token, id } = await firstCall(alice);
    // Sent straight back, as a steered model would: nothing.
    expect(textOf(await call(alice.tenant, { confirmation: token }))).toMatch(/^Not confirmed: the user has not approved it in the browser yet/);
    expect(await draftOf(alice)).toEqual(DRAFT);
    // The page shows what will happen to the signed-in owner.
    const view = await browser(id, { cookie: alice.cookie });
    expect(view.status).toBe(200);
    expect(await view.json()).toMatchObject({ tool: "clear_draft", word: "DISCARD", status: "pending", summary: expect.stringMatching(/^Discard your draft order \(1 line for "Acme"\)/) });
    const ok = await approve(alice, id, " discard ");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: "approved" });
    const cleared = await call(alice.tenant, { confirmation: token });
    expect(cleared.structuredContent?.cleared).toBe(true);
    expect(await draftOf(alice)).toBeNull();
    // Reused: the same draft again, the same token again.
    await seedDraft(alice);
    expect(textOf(await call(alice.tenant, { confirmation: token }))).toMatch(/^Not confirmed: that approval was already used/);
    expect(await draftOf(alice)).toEqual(DRAFT);
    // And the approval can't be decided again.
    expect((await approve(alice, id)).status).toBe(409);
  });

  it("missing approval: a token with no browser approval, a tampered token, or another user's approval changes nothing", async () => {
    const alice = await signUp();
    const bob = await signUp();
    await seedDraft(alice);
    await seedDraft(bob);
    // A form-path token (no approval id) sent as `confirmation`.
    const asked = await call(alice.tenant, {}, { form: true });
    const formToken = (asked as unknown as { requestState?: string }).requestState ?? "";
    expect(formToken).toMatch(/^v1\./);
    expect(textOf(await call(alice.tenant, { confirmation: formToken }))).toMatch(/^Not confirmed: that token was not issued for a browser approval/);
    // Tampered.
    const { token, id } = await firstCall(alice);
    expect(textOf(await call(alice.tenant, { confirmation: `${token.slice(0, -2)}zz` }))).toMatch(/^Not confirmed: that confirmation token is not valid/);
    // Approved by Alice, sent by Bob: sealed for Alice.
    expect((await approve(alice, id)).status).toBe(200);
    expect(textOf(await call(bob.tenant, { confirmation: token }))).toMatch(/^Not confirmed: that confirmation was given to someone else/);
    // The approval record gone (as after expiry or the alarm's cleanup): not found.
    await runInDurableObject(userStateFor(alice.tenant), async (_: UserState, state) => {
      await state.storage.delete("approvals");
    });
    expect(textOf(await call(alice.tenant, { confirmation: token }))).toMatch(/^Not confirmed: that approval doesn't exist or has expired/);
    expect(await draftOf(alice)).toEqual(DRAFT);
    expect(await draftOf(bob)).toEqual(DRAFT);
  });

  it("expired: the sealed token, and the approval in the browser", async () => {
    const alice = await signUp();
    await seedDraft(alice);
    const { token, id } = await firstCall(alice);
    expect((await approve(alice, id)).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + (CONFIRMATION_TTL_SECONDS + 5) * 1000);
    expect(textOf(await call(alice.tenant, { confirmation: token }))).toMatch(/^Not confirmed: that confirmation has expired/);
    vi.useRealTimers();
    expect(await draftOf(alice)).toEqual(DRAFT);
    // An approval past its time is not shown or decidable (its expiry moved into the past).
    const second = await firstCall(alice);
    await runInDurableObject(userStateFor(alice.tenant), async (_: UserState, state) => {
      const all = (await state.storage.get<Record<string, BrowserApproval>>("approvals")) ?? {};
      all[second.id]!.exp = Date.now() - 1;
      await state.storage.put("approvals", all);
    });
    expect((await browser(second.id, { cookie: alice.cookie })).status).toBe(404);
    expect((await approve(alice, second.id)).status).toBe(404);
    expect(textOf(await call(alice.tenant, { confirmation: second.token }))).toMatch(/^Not confirmed: that approval doesn't exist or has expired/);
    expect(await draftOf(alice)).toEqual(DRAFT);
  });

  it("mismatched: the draft changed after approval, so the approval no longer applies", async () => {
    const alice = await signUp();
    await seedDraft(alice);
    const { token, id } = await firstCall(alice);
    expect((await approve(alice, id)).status).toBe(200);
    const changed = { ...DRAFT, lines: [...DRAFT.lines, { product: "Gadget", quantity: 1 }], updatedAt: 2 };
    await seedDraft(alice, changed);
    expect(textOf(await call(alice.tenant, { confirmation: token }))).toMatch(/^Not confirmed: the details changed/);
    expect(await draftOf(alice)).toEqual(changed);
  });

  it("declined in the browser, or too many wrong words: refused, and the draft is unchanged", async () => {
    const alice = await signUp();
    await seedDraft(alice);
    const declined = await firstCall(alice);
    const no = await browser(declined.id, { cookie: alice.cookie, method: "POST", body: { decision: "deny" } });
    expect(await no.json()).toMatchObject({ status: "denied" });
    expect(textOf(await call(alice.tenant, { confirmation: declined.token }))).toMatch(/^Not confirmed: the user declined it in the browser/);
    const guessed = await firstCall(alice);
    for (let i = 0; i < 4; i++) expect((await approve(alice, guessed.id, "DELETE")).status).toBe(422);
    expect((await approvalOf(alice, guessed.id))?.status).toBe("pending");
    expect(await (await approve(alice, guessed.id, "DELETE")).json()).toMatchObject({ status: "denied" });
    expect((await approve(alice, guessed.id)).status).toBe(409); // too late for the right word
    expect(textOf(await call(alice.tenant, { confirmation: guessed.token }))).toMatch(/^Not confirmed: the user declined it in the browser/);
    expect(await draftOf(alice)).toEqual(DRAFT);
  });
});

describe("the browser approval: the same signed-in user, and a protected POST", () => {
  it("no session: 401; another signed-in user (even in the same company): the same 404 as a missing id", async () => {
    const alice = await signUp();
    const bob = await signUp();
    // Bob joins Alice's company as an admin: still not his approval.
    await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
      .bind(`mem-${crypto.randomUUID()}`, alice.orgId, bob.userId, "admin", new Date().toISOString())
      .run();
    await seedDraft(alice);
    const { token, id } = await firstCall(alice);
    expect((await browser(id)).status).toBe(401);
    expect((await browser(id, { method: "POST", body: { decision: "approve", typed: "DISCARD" } })).status).toBe(401);
    const missing = await (await browser("0".repeat(32), { cookie: bob.cookie })).json();
    const bobView = await browser(id, { cookie: bob.cookie });
    expect(bobView.status).toBe(404);
    expect(await bobView.json()).toEqual(missing);
    expect((await approve(bob, id)).status).toBe(404);
    expect((await approvalOf(alice, id))?.status).toBe("pending");
    expect(textOf(await call(alice.tenant, { confirmation: token }))).toMatch(/^Not confirmed: the user has not approved it in the browser yet/);
    expect(await draftOf(alice)).toEqual(DRAFT);
  });

  it("a removed member can no longer see or approve it", async () => {
    const alice = await signUp();
    await seedDraft(alice);
    const { id } = await firstCall(alice);
    await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ?1').bind(alice.userId).run();
    expect((await browser(id, { cookie: alice.cookie })).status).toBe(404);
    expect((await approve(alice, id)).status).toBe(404);
    expect((await approvalOf(alice, id))?.status).toBe("pending");
  });

  it("refuses a POST with no Origin, another Origin, a cross-site fetch, or a non-JSON body (403), before reading the session", async () => {
    const alice = await signUp();
    await seedDraft(alice);
    const { token, id } = await firstCall(alice);
    const body = JSON.stringify({ decision: "approve", typed: "DISCARD" });
    const attempts: Record<string, string>[] = [
      { Origin: "" },
      { Origin: "https://evil.example" },
      { "Sec-Fetch-Site": "cross-site" },
      { "Content-Type": "text/plain" },
      { "Content-Type": "application/x-www-form-urlencoded" },
    ];
    for (const changes of attempts) {
      const headers: Record<string, string> = { Cookie: alice.cookie, Accept: "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json", ...changes };
      if (headers.Origin === "") delete headers.Origin; // no Origin header at all
      expect((await SELF.fetch(`${ORIGIN}/api/approvals/${id}`, { method: "POST", headers, body })).status).toBe(403);
    }
    expect((await SELF.fetch(`${ORIGIN}/api/approvals/${id}`, { method: "PUT", headers: { Cookie: alice.cookie } })).status).toBe(405);
    expect((await approvalOf(alice, id))?.status).toBe("pending");
    expect(textOf(await call(alice.tenant, { confirmation: token }))).toMatch(/^Not confirmed: the user has not approved it in the browser yet/);
    expect(await draftOf(alice)).toEqual(DRAFT);
  });

  it("the page is served with a strict CSP and fills values as text", async () => {
    const page = await SELF.fetch(`${ORIGIN}/approve?id=${"a".repeat(32)}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Security-Policy")).toMatch(/frame-ancestors 'none'/);
    expect(page.headers.get("Content-Security-Policy")).toMatch(/script-src 'self'/);
    expect(await page.text()).toContain('data-page="approve"');
  });
});

describe("the audit log", () => {
  it("records the first call as pending, a refusal, then ok, and never the token", async () => {
    const entries: AuditEntry[] = [];
    const sink: AuditSink = async (_t, entry) => void entries.push(entry);
    const alice = await signUp();
    await seedDraft(alice);
    const { token, id } = await firstCall(alice, { sink });
    await call(alice.tenant, { confirmation: token }, { sink });
    expect((await approve(alice, id)).status).toBe(200);
    await call(alice.tenant, { confirmation: token }, { sink });
    expect(entries.map((e) => e.outcome)).toEqual(["pending:confirmation", "refused:confirmation", "ok"]);
    expect(JSON.stringify(entries)).not.toContain(token);
  });
});
