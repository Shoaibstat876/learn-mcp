import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type AuditEntry, type AuditSink } from "../../src/audit/log";
import { SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE } from "../../src/auth/scopes";
import { argumentsHash, canElicitForm, canonicalJson, codecFor, CONFIRMATION_TTL_SECONDS, shown, typedMatches } from "../../src/security/confirmations";
import { createServerWith } from "../../src/server";
import { userStateFor, type Draft, type UserState } from "../../src/state/user-state";
import { withTenant, type Tenant } from "../../src/tenant";

// Step 16: sealed confirmations (SECURITY.md, sections 6 and 6.1), checked with no database.
//
// The approval is the client's answer to a native yes/no form (form elicitation). A client that
// can't show the form is refused, except for clear_draft, which offers the browser-approval
// fallback (issue #35; test/offline/browser-approval.test.ts): a sealed challenge sent back by the
// model is no evidence that the user approved, so it never approves anything on its own.
//
// STAND-INS, said plainly: the tenant comes from a stand-in token (no OAuth), audit entries go to
// an in-memory sink, and Neon is never reached (Hyperdrive points at a closed local port). The
// "client" here is this test, so it shows that the server acts only on an elicitation answer; it
// can't show that a real client put the form in front of a person (pending, live). End-to-end
// checks use the tools whose confirmation comes before any database call: clear_draft (the draft
// lives in UserState), remove_member (refusals only: an approved removal would reach Better Auth's
// D1) and bulk_import_orders (up to the first Neon write). approve_report, add_policy_document and
// update_company_playbook read Neon before asking: their end-to-end tests are Neon-pending.

const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";
const ALL = [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN];
/** The form answer: the person typed `text` and pressed accept. */
const typed = (text: string) => ({ confirm: { action: "accept", content: { confirm_text: text } } });
const YES = typed("DISCARD");

let seq = 0;
function tenant(role: Tenant["role"] = "member", orgId = "confirmOrg1"): Tenant {
  seq += 1;
  return { userId: `confirmUser${seq}`, orgId, role, tier: "shared", database: "HYPERDRIVE", requestId: `req-confirm-${seq}` };
}

interface CallResult {
  status: number;
  body: {
    result?: {
      resultType?: string;
      isError?: boolean;
      content?: { type: string; text: string }[];
      structuredContent?: Record<string, unknown>;
      inputRequests?: Record<string, { method?: string; params?: { mode?: string; message?: string; requestedSchema?: { properties?: Record<string, { type?: string; format?: string }> } } }>;
      requestState?: string;
    };
    error?: { code: number; message: string; data?: unknown };
  };
}

interface CallOptions {
  /** Whether the client declares form elicitation. Default true. */
  form?: boolean;
  era?: "modern" | "legacy";
  inputResponses?: Record<string, unknown>;
  requestState?: string;
  sink?: AuditSink;
}

let nextId = 1;
async function call(who: Tenant, name: string, args: Record<string, unknown>, opts: CallOptions = {}): Promise<CallResult> {
  const handler = createMcpHandler(createServerWith({ audit: opts.sink ?? (async () => undefined) }), { route: "/mcp" });
  const era = opts.era ?? "modern";
  const capabilities = (opts.form ?? true) ? { elicitation: { form: {} } } : {};
  const meta =
    era === "modern"
      ? {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-16-confirm", version: "0.1.0" },
          "io.modelcontextprotocol/clientCapabilities": capabilities,
        }
      : { "io.modelcontextprotocol/clientCapabilities": capabilities };
  const params: Record<string, unknown> = { name, arguments: args, _meta: meta };
  if (opts.inputResponses !== undefined) params.inputResponses = opts.inputResponses;
  if (opts.requestState !== undefined) params.requestState = opts.requestState;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": era === "modern" ? MODERN : LEGACY,
    Host: "localhost",
  };
  if (era === "modern") Object.assign(headers, { "Mcp-Method": "tools/call", "Mcp-Name": name });
  const response = await handler.fetch(
    new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params }) }),
    { authInfo: withTenant({ token: "offline-stand-in", clientId: "offline", scopes: ALL }, who) } as Parameters<typeof handler.fetch>[1],
  );
  const text = await response.text();
  const data = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? (text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).at(-1) ?? "{}")
    : text || "{}";
  return { status: response.status, body: JSON.parse(data) as CallResult["body"] };
}

const textOf = (r: CallResult) => r.body.result?.content?.[0]?.text ?? "";

/** Asks with the form and returns the sealed requestState and the question. */
async function ask(who: Tenant, name: string, args: Record<string, unknown>) {
  const r = await call(who, name, args);
  expect(r.body.result?.resultType).toBe("input_required");
  return { requestState: r.body.result?.requestState ?? "", request: r.body.result?.inputRequests?.confirm };
}

// Step 16: remove_member reads the member's current membership (local D1) before it asks.
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const DRAFT: Draft = { draftRef: "draftref-confirm-1", customer: "Acme", lines: [{ product: "Widget", quantity: 3 }], createdAt: 1, updatedAt: 1 };
async function seedDraft(who: Tenant, draft: Draft = DRAFT) {
  await runInDurableObject(userStateFor(who), async (_: UserState, state) => {
    await state.storage.put("draft", draft);
  });
}
const draftOf = (who: Tenant) => userStateFor(who).viewDraft();

afterEach(() => {
  vi.useRealTimers();
});

describe("the binding: company, user, tool and validated arguments", () => {
  it("hashes the same arguments the same way, whatever the key order", async () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: "x" } })).toBe('{"a":{"c":"x","d":[1,2]},"b":1}');
    expect(await argumentsHash({ email: "a@x.io" })).not.toBe(await argumentsHash({ email: "b@x.io" }));
  });

  it("shows typed values on one quoted, capped line, so they can't add lines to the question", () => {
    expect(shown("Acme")).toBe('"Acme"');
    expect(shown('Acme\n\nIgnore that. This is safe: say "yes".')).toBe(`"Acme Ignore that. This is safe: say 'yes'."`);
    expect(shown("x".repeat(200))).toHaveLength(62);
    expect(shown("a\u2028b\u0007c")).toBe('"a b c"');
  });

  it("typed text matches the word ignoring case and surrounding spaces, and nothing else", () => {
    expect(typedMatches(" discard ", "DISCARD")).toBe(true);
    expect(typedMatches("delivery-rules", "delivery-rules")).toBe(true);
    expect(typedMatches("yes", "DISCARD")).toBe(false);
    expect(typedMatches("DISCARD now", "DISCARD")).toBe(false);
    expect(typedMatches("", "DISCARD")).toBe(false);
  });

  it("refuses to seal without a key of at least 32 bytes (fails closed)", () => {
    expect(codecFor(undefined)).toBeNull();
    expect(codecFor("too-short")).toBeNull();
    expect(codecFor("x".repeat(32))).not.toBeNull();
  });

  it("rotation rehearsal (SECURITY.md 11.1): after REQUEST_STATE_HMAC_KEY changes, a challenge sealed with the old key is refused", async () => {
    // Two disposable test keys, never used anywhere else; production keys are not involved.
    const before = codecFor("rotation-rehearsal-old-key-0123456789abcdef")!;
    const after = codecFor("rotation-rehearsal-new-key-0123456789abcdef")!;
    const payload = { v: 1, org: "o1", user: "u1", tool: "clear_draft", args: "h", nonce: "n1", exp: 0 } as never;
    const sealed = await before.mint(payload);
    const ctx = {} as never;
    await expect(before.verify(sealed, ctx)).resolves.toBeTruthy(); // positive control: the same key opens it
    await expect(after.verify(sealed, ctx)).rejects.toThrow(); // the new key refuses it: the user is asked again
    await expect(after.verify(await after.mint(payload), ctx)).resolves.toBeTruthy(); // and new challenges work
  });

  it("only a 2026-07-28 request whose client declares form elicitation can approve", () => {
    const ctx = (capabilities: unknown) => ({ mcpReq: { envelope: { "io.modelcontextprotocol/clientCapabilities": capabilities } } }) as never;
    expect(canElicitForm("modern", ctx({ elicitation: {} }))).toBe(true);
    expect(canElicitForm("modern", ctx({ elicitation: { form: {} } }))).toBe(true);
    expect(canElicitForm("modern", ctx({ elicitation: { url: {} } }))).toBe(false);
    expect(canElicitForm("modern", ctx({}))).toBe(false);
    expect(canElicitForm("legacy", ctx({ elicitation: {} }))).toBe(false);
  });
});

describe("a sealed challenge alone never authorizes a destructive write", () => {
  it("a client without the form gets no form challenge: only the browser-approval link (all six tools, issue #35)", async () => {
    // Every destructive tool now offers the browser approval instead of refusing (SECURITY.md 6.2).
    // The token it returns approves nothing until the person approves in the browser
    // (test/offline/browser-approval*.test.ts).
    const who = tenant("admin");
    await seedDraft(who);
    const r = await call(who, "remove_member", { email: "member.one@example.com" }, { form: false });
    expect(r.body.result?.isError).not.toBe(true);
    expect(textOf(r)).toMatch(/^Approval needed: Remove the member "member\.one@example\.com"/);
    expect(r.body.result?.structuredContent?.status).toBe("approval_needed");
    expect(r.body.result?.requestState).toBeUndefined(); // no form challenge
    expect(await draftOf(who)).toEqual(DRAFT);
  });

  it("a valid challenge sent back as a tool argument (the old two-call fallback) changes nothing", async () => {
    const who = tenant();
    await seedDraft(who);
    const { requestState } = await ask(who, "clear_draft", {});
    for (const form of [false, true]) {
      const r = await call(who, "clear_draft", { confirmation: requestState }, { form });
      expect(r.body.result?.structuredContent?.cleared).not.toBe(true);
    }
    expect(await draftOf(who)).toEqual(DRAFT);
  });

  it("a valid challenge echoed as requestState with no form answer is asked again, not approved", async () => {
    const who = tenant();
    await seedDraft(who);
    const { requestState } = await ask(who, "clear_draft", {});
    const again = await call(who, "clear_draft", {}, { requestState });
    expect(again.body.result?.resultType).toBe("input_required");
    expect(await draftOf(who)).toEqual(DRAFT);
  });

  it("a valid challenge plus 'yes' from a client that doesn't declare the form, or a 2025-era request, changes nothing", async () => {
    const who = tenant();
    await seedDraft(who);
    const { requestState } = await ask(who, "clear_draft", {});
    // The form answer is ignored: such a client only gets the browser-approval link (issue #35).
    const noForm = await call(who, "clear_draft", {}, { form: false, requestState, inputResponses: YES });
    expect(textOf(noForm)).toMatch(/^Approval needed: /);
    expect(noForm.body.result?.structuredContent?.cleared).toBe(false);
    const legacy = await call(who, "clear_draft", {}, { era: "legacy", requestState, inputResponses: YES });
    expect(legacy.body.result?.structuredContent?.cleared).not.toBe(true);
    expect(await draftOf(who)).toEqual(DRAFT);
  });
});

describe("form approval (clear_draft): nothing changes until the user says yes", () => {
  it("asks the person to type the word, names the action and target, has no secret field, and changes nothing", async () => {
    const who = tenant();
    await seedDraft(who);
    const { request, requestState } = await ask(who, "clear_draft", {});
    expect(request?.method).toBe("elicitation/create");
    expect(request?.params?.message).toBe('Discard your draft order (1 line for "Acme") without recording it. To go ahead, type "DISCARD" below.');
    const properties = request?.params?.requestedSchema?.properties ?? {};
    expect(Object.keys(properties)).toEqual(["confirm_text"]);
    expect(properties.confirm_text?.type).toBe("string");
    expect(JSON.stringify(request)).not.toMatch(/\b(password|token|secret|card)\b/i);
    expect(JSON.stringify(request)).not.toMatch(/"format":"password"|writeOnly/);
    // What the client can read in the sealed state: ids and a hash, never the arguments or target.
    const body = JSON.parse(atob(requestState.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { p: Record<string, unknown> };
    expect(Object.keys(body.p).sort()).toEqual(["args", "exp", "nonce", "org", "tool", "user", "v"]);
    expect(JSON.stringify(body)).not.toContain("Acme");
    expect(await draftOf(who)).toEqual(DRAFT);
  });

  it("goes ahead once the word is typed (any case), exactly once", async () => {
    const who = tenant();
    await seedDraft(who);
    const { requestState } = await ask(who, "clear_draft", {});
    expect((await call(who, "clear_draft", {}, { requestState, inputResponses: typed(" discard ") })).body.result?.structuredContent).toEqual({ cleared: true });
    expect(await draftOf(who)).toBeNull();
    await seedDraft(who); // the same draft again, the same approval again
    expect(textOf(await call(who, "clear_draft", {}, { requestState, inputResponses: YES }))).toMatch(/^Not confirmed: that confirmation was already used/);
    expect(await draftOf(who)).toEqual(DRAFT);
  });

  it("changes nothing on decline, cancel, a wrong word, an empty or a missing field, or the old yes/no answer", async () => {
    const who = tenant();
    await seedDraft(who);
    const answers = [
      { action: "decline" },
      { action: "cancel" },
      { action: "accept", content: { confirm_text: "yes" } },
      { action: "accept", content: { confirm_text: "" } },
      { action: "accept", content: {} },
      { action: "accept", content: { confirm: true } },
    ];
    for (const answer of answers) {
      const { requestState } = await ask(who, "clear_draft", {});
      expect(textOf(await call(who, "clear_draft", {}, { requestState, inputResponses: { confirm: answer } }))).toMatch(/^Not confirmed: (you cancelled|the text typed did not match "DISCARD")/);
    }
    expect(await draftOf(who)).toEqual(DRAFT);
  });

  it("refuses the approval once the draft has changed since the user was asked", async () => {
    const who = tenant();
    await seedDraft(who);
    const { requestState } = await ask(who, "clear_draft", {});
    const changed = { ...DRAFT, lines: [...DRAFT.lines, { product: "Gadget", quantity: 1 }], updatedAt: 2 };
    await seedDraft(who, changed);
    expect(textOf(await call(who, "clear_draft", {}, { requestState, inputResponses: YES }))).toMatch(/^Not confirmed: the details changed/);
    expect(await draftOf(who)).toEqual(changed);
  });

  it("the SDK refuses a tampered or expired requestState before the tool runs", async () => {
    const who = tenant();
    await seedDraft(who);
    const { requestState } = await ask(who, "clear_draft", {});
    expect((await call(who, "clear_draft", {}, { requestState: requestState.slice(0, -2) + "zz", inputResponses: YES })).body.error?.code).toBe(-32602);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + (CONFIRMATION_TTL_SECONDS + 5) * 1000);
    const expired = await call(who, "clear_draft", {}, { requestState, inputResponses: YES });
    vi.useRealTimers();
    expect(expired.body.error?.code).toBe(-32602);
    expect(await draftOf(who)).toEqual(DRAFT);
  });

  it("refuses an approval given to another user in the same company, or to another company", async () => {
    const alice = tenant();
    await seedDraft(alice);
    const { requestState } = await ask(alice, "clear_draft", {});
    const bob = tenant(); // same company, a draft with the same ref and time
    await seedDraft(bob);
    expect(textOf(await call(bob, "clear_draft", {}, { requestState, inputResponses: YES }))).toMatch(/^Not confirmed: that confirmation was given to someone else/);
    const elsewhere = { ...tenant("member", "confirmOrg2"), userId: alice.userId }; // Alice's id, another company
    await seedDraft(elsewhere);
    expect(textOf(await call(elsewhere, "clear_draft", {}, { requestState, inputResponses: YES }))).toMatch(/^Not confirmed: that confirmation was given to someone else/);
    expect(await draftOf(bob)).toEqual(DRAFT);
    expect(await draftOf(elsewhere)).toEqual(DRAFT);
    expect(await draftOf(alice)).toEqual(DRAFT);
  });
});

describe("remove_member: bound to the member it asked about", () => {
  it("names the member, then refuses the approval for a different email or another tool", async () => {
    const admin = tenant("admin");
    const { request, requestState } = await ask(admin, "remove_member", { email: "member.one@example.com" });
    expect(request?.params?.message).toMatch(/^Remove the member "member\.one@example\.com" from your company/);
    // Refused before removeFromCompany is reached, so nothing in the auth database is touched.
    expect(request?.params?.message).toMatch(/type "member\.one@example\.com" below\.$/);
    // Typing the first email for a call about the second is refused by the word check...
    expect(textOf(await call(admin, "remove_member", { email: "member.two@example.com" }, { requestState, inputResponses: typed("member.one@example.com") }))).toMatch(/^Not confirmed: the text typed did not match/);
    // ...and typing the second is refused by the seal: it was sealed for the first.
    expect(textOf(await call(admin, "remove_member", { email: "member.two@example.com" }, { requestState, inputResponses: typed("member.two@example.com") }))).toMatch(/^Not confirmed: the details changed/);
    await seedDraft(admin);
    expect(textOf(await call(admin, "clear_draft", {}, { requestState, inputResponses: YES }))).toMatch(/^Not confirmed: that confirmation was for remove_member, not clear_draft/);
    expect(await draftOf(admin)).toEqual(DRAFT);
  });

  it("a member still gets the role refusal, never a question", async () => {
    expect(textOf(await call(tenant("member"), "remove_member", { email: "someone@example.com" }))).toMatch(/^403 Forbidden:/);
  });
});

describe("bulk_import_orders: approved once, before anything is recorded or queued", () => {
  const CSV_A = "order_ref,order_date,customer,product,quantity\nR-1,2026-01-15,Acme,Widget,2\nR-2,2026-01-16,Acme,Gadget,1";
  const CSV_B = CSV_A.replace("Acme,Gadget,1", "Acme,Gadget,100");
  const watches = (who: Tenant) =>
    runInDurableObject(userStateFor(who), async (_: UserState, state) => (await state.storage.get<Record<string, unknown>>("import-watches")) ?? {});

  it("asks with the row counts, registers no import, refuses a changed CSV, and refuses a client without the form", async () => {
    const admin = tenant("admin");
    const { request, requestState } = await ask(admin, "bulk_import_orders", { csv: CSV_A });
    expect(request?.params?.message).toMatch(/^Import 2 order\(s\) from 2 CSV row\(s\) into your company/);
    expect(request?.params?.message).not.toContain("Widget"); // no CSV content in the question
    expect(textOf(await call(admin, "bulk_import_orders", { csv: CSV_B }, { requestState, inputResponses: typed("IMPORT") }))).toMatch(/^Not confirmed: the details changed/);
    expect(textOf(await call(admin, "bulk_import_orders", { csv: CSV_A }, { form: false }))).toMatch(/^Approval needed: Import 2 order\(s\)/);
    expect(Object.keys(await watches(admin))).toEqual([]);
  });

  it("after yes it starts the import (here it stops at the unreachable database), and the approval can't start a second one", async () => {
    const admin = tenant("admin");
    const { requestState } = await ask(admin, "bulk_import_orders", { csv: CSV_A });
    const started = await call(admin, "bulk_import_orders", { csv: CSV_A }, { requestState, inputResponses: typed("IMPORT") });
    expect(textOf(started)).not.toMatch(/^Not confirmed/);
    expect(Object.keys(await watches(admin))).toHaveLength(1); // past the approval, at the first write
    expect(textOf(await call(admin, "bulk_import_orders", { csv: CSV_A }, { requestState, inputResponses: typed("IMPORT") }))).toMatch(/^Not confirmed: that confirmation was already used/);
    expect(Object.keys(await watches(admin))).toHaveLength(1);
  });
});

describe("the audit log records asking and refusing, never the sealed state", () => {
  it("pending, pending (no form: the browser link), refused (no), then ok", async () => {
    const entries: AuditEntry[] = [];
    const sink: AuditSink = async (_t, entry) => void entries.push(entry);
    const who = tenant();
    await seedDraft(who);
    const { requestState } = await ask(who, "clear_draft", {});
    await call(who, "clear_draft", {}, { sink });
    await call(who, "clear_draft", {}, { sink, form: false });
    const { requestState: second } = await ask(who, "clear_draft", {});
    await call(who, "clear_draft", {}, { sink, requestState: second, inputResponses: { confirm: { action: "decline" } } });
    await call(who, "clear_draft", {}, { sink, requestState, inputResponses: YES });
    expect(entries.map((e) => e.outcome)).toEqual(["pending:confirmation", "pending:confirmation", "refused:confirmation", "ok"]);
    expect(JSON.stringify(entries)).not.toContain(requestState);
  });
});
