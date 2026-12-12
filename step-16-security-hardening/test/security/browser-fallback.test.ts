import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { userStateFor } from "../../src/state/user-state";
import type { Tenant } from "../../src/tenant";
import { connectNewUser, registerClient, type SignedInUser } from "../auth-helpers";
import { callTool, confirmTool, mcpRaw, useToken, type McpResponse, type ToolResult } from "../mcp";
import { seedCompany, withOwnerRollback } from "../sales-helpers";

// Step 16 (issue #35): the two-call browser-approval fallback, end to end against real Postgres on
// the step-16-test Neon branch (reset and migrated by test/global-setup.ts), the local D1 sign-in
// database, local Durable Objects and the real local queue. Real sign-in: every /mcp call carries a
// real access token, and the approval is given through the real /api/approvals API with the same
// user's Better Auth session cookie (the browser in test/auth-helpers.ts), as the /approve page does.
//
// The client here declares NO form elicitation (callTool), so each confirmed tool answers the first
// call with "Approval needed:" and a link. For each flow: the first call leaves business state as it
// was, the token sent straight back does nothing, and after the person approves on the page the
// second call does the approved action once. (approve_report's case is in
// test/reports/report-flow.test.ts, beside its Workflow helpers.) None of this is live proof.

let clientId: string;
afterEach(() => useToken(undefined));
beforeAll(async () => {
  clientId = await registerClient();
});

async function newCompany(): Promise<{ user: SignedInUser; tenant: Tenant }> {
  const user = await connectNewUser(clientId);
  await seedCompany(user.orgId);
  const tenant: Tenant = { userId: user.userId, orgId: user.orgId, role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: crypto.randomUUID() };
  return { user, tenant };
}
async function newAdmin(orgId: string): Promise<SignedInUser> {
  return connectNewUser(clientId, {
    chooseOrgId: orgId,
    afterSignUp: async (userId) => {
      await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
        .bind(crypto.randomUUID(), orgId, userId, "admin", new Date().toISOString())
        .run();
    },
  });
}
/** A new member of `orgId` (a membership row in local D1, as the organization plugin writes it). */
async function addMembership(orgId: string, userId: string, role: "member" | "admin"): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(id, orgId, userId, role, new Date().toISOString())
    .run();
  return id;
}
/** The membership `userId` has in `orgId` now (its row id and role), or null. */
const membershipOf = (orgId: string, userId: string) =>
  env.DB.prepare('SELECT "id", "role" FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(orgId, userId).first<{ id: string; role: string }>();
const emailOf = async (userId: string) =>
  (await env.DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?1').bind(userId).first<{ email: string }>())?.email ?? "";
/** The approval as the page sees it (its status: pending, approved, used). */
async function approvalStatus(user: SignedInUser, pending: Pending): Promise<unknown> {
  const id = new URL(pending.approval_url).searchParams.get("id") ?? "";
  return ((await user.browser.getJson(`/api/approvals/${id}`)) as { status?: unknown }).status;
}
async function as<T>(user: SignedInUser, work: () => Promise<T>): Promise<T> {
  useToken(user.accessToken);
  try {
    return await work();
  } finally {
    useToken(undefined);
  }
}

const text = (r: McpResponse<ToolResult>) => r.body.result?.content?.[0]?.text ?? "";
type Pending = { approval_url: string; confirmation: string } & Record<string, unknown>;

/** The first call: must ask for a browser approval, not act. */
async function firstCall(name: string, args: Record<string, unknown>): Promise<Pending> {
  const r = await callTool(name, args);
  expect(r.body.result?.isError, text(r)).not.toBe(true);
  expect(text(r)).toMatch(/^Approval needed: /);
  const pending = r.body.result?.structuredContent as Pending;
  expect(pending.confirmation).toMatch(/^v1\./);
  return pending;
}
/** The person, signed in as `user`, approves on the page by typing `word`. */
async function approveInBrowser(user: SignedInUser, pending: Pending, tool: string, word: string): Promise<void> {
  const id = new URL(pending.approval_url).searchParams.get("id") ?? "";
  expect(await user.browser.getJson(`/api/approvals/${id}`)).toMatchObject({ tool, word, status: "pending" });
  expect(await user.browser.postJson(`/api/approvals/${id}`, { decision: "approve", typed: word })).toMatchObject({ status: "approved" });
}

describe("add_policy_document: a replacement waits for the browser approval; a new document doesn't ask", () => {
  it("first call keeps the old version; after approval the second call replaces it once; a version saved meanwhile is never replaced", { timeout: 180_000 }, async () => {
    const { user } = await newCompany();
    const id = "returns-rules";
    const stored = () =>
      withOwnerRollback(async (c) => ({
        version: (await c.query<{ version: number }>("SELECT version FROM public.policy_documents WHERE org_id = $1 AND document_id = $2", [user.orgId, id])).rows[0]?.version ?? null,
        rules: (await c.query<{ content: string }>("SELECT content FROM public.policy_passages WHERE org_id = $1 AND document_id = $2 ORDER BY line", [user.orgId, id])).rows.map((r) => r.content),
      }));
    const v1 = { document_id: id, title: "Returns", text: "1. Returns are accepted within 14 days.\n" };
    const v2 = { document_id: id, title: "Returns", text: "1. Returns are accepted within 30 days.\n" };

    await as(user, async () => {
      // A new document: saved at once, no approval asked, even without the form.
      const created = await callTool("add_policy_document", v1);
      expect(text(created)).not.toMatch(/^Approval needed/);
      expect(created.body.result?.structuredContent).toMatchObject({ version: 1, replaced: false });
      const before = await stored();
      expect(before.version).toBe(1);

      // Replacing it: asked, nothing changed.
      const pending = await firstCall("add_policy_document", v2);
      expect(pending).toMatchObject({ document_id: id, replaced: false });
      expect(pending.version).toBeUndefined();
      expect(await stored()).toEqual(before);
      expect(text(await callTool("add_policy_document", { ...v2, confirmation: pending.confirmation }))).toMatch(/^Not confirmed: the user has not approved it in the browser yet/);
      expect(await stored()).toEqual(before);

      await approveInBrowser(user, pending, "add_policy_document", id);
      const replaced = await callTool("add_policy_document", { ...v2, confirmation: pending.confirmation });
      expect(replaced.body.result?.structuredContent).toMatchObject({ version: 2, replaced: true });
      const after = await stored();
      expect(after.version).toBe(2);
      expect(after.rules.join("\n")).toContain("30 days");
      // Reused: refused, version 2 stays.
      expect(text(await callTool("add_policy_document", { ...v2, confirmation: pending.confirmation }))).toMatch(/^Not confirmed:/);
      expect(await stored()).toEqual(after);

      // Approved for version 2, but version 3 is saved before the second call: refused, version 3 stays.
      const v4 = { ...v2, text: "1. Returns are accepted within 60 days.\n" };
      const stale = await firstCall("add_policy_document", v4);
      await approveInBrowser(user, stale, "add_policy_document", id);
      expect((await confirmTool("add_policy_document", { ...v2, text: "1. Returns are accepted within 45 days.\n" }, id)).asked).toBe(true);
      const v3 = await stored();
      expect(v3.version).toBe(3);
      expect(text(await callTool("add_policy_document", { ...v4, confirmation: stale.confirmation }))).toMatch(/^Not confirmed: the details changed/);
      expect(await stored()).toEqual(v3);
    });
  });
});

describe("update_company_playbook: an overwrite waits for the browser approval; the first playbook doesn't ask", () => {
  it("first call shows the current playbook unchanged; after approval the second call overwrites it once", { timeout: 180_000 }, async () => {
    const { user } = await newCompany();
    const otherAdmin = await newAdmin(user.orgId);
    const stored = () =>
      withOwnerRollback(async (c) => {
        const row = (await c.query<{ revision: number; monthly_sales_target: string | null }>("SELECT revision, monthly_sales_target FROM public.company_playbooks WHERE org_id = $1", [user.orgId])).rows[0];
        return row === undefined ? null : { revision: Number(row.revision), target: row.monthly_sales_target === null ? null : Number(row.monthly_sales_target) };
      });
    const playbook = (target: number) => ({ monthly_sales_target: target, product_terms: ["Black Tea 1kg: minimum 5 units"], signoff_steps: [] });

    await as(user, async () => {
      const firstPlaybook = await callTool("update_company_playbook", playbook(1000));
      expect(text(firstPlaybook)).not.toMatch(/^Approval needed/);
      expect(await stored()).toEqual({ revision: 1, target: 1000 });

      const pending = await firstCall("update_company_playbook", playbook(2000));
      expect(pending).toMatchObject({ revision: 1, monthly_sales_target: "1000.00" }); // the current playbook, unchanged
      expect(String(pending.skill_digest)).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(await stored()).toEqual({ revision: 1, target: 1000 });
      expect(text(await callTool("update_company_playbook", { ...playbook(2000), confirmation: pending.confirmation }))).toMatch(/^Not confirmed: the user has not approved it in the browser yet/);
      expect(await stored()).toEqual({ revision: 1, target: 1000 });

      await approveInBrowser(user, pending, "update_company_playbook", "OVERWRITE");
      const saved = await callTool("update_company_playbook", { ...playbook(2000), confirmation: pending.confirmation });
      expect(saved.body.result?.structuredContent).toMatchObject({ revision: 2, monthly_sales_target: "2000.00" });
      expect(await stored()).toEqual({ revision: 2, target: 2000 });
      expect(text(await callTool("update_company_playbook", { ...playbook(2000), confirmation: pending.confirmation }))).toMatch(/^Not confirmed:/);
      expect(await stored()).toEqual({ revision: 2, target: 2000 });
    });

    // Approved for revision 2, but another admin saves revision 3 first: refused, revision 3 stays.
    const stale = await as(user, () => firstCall("update_company_playbook", playbook(4000)));
    await approveInBrowser(user, stale, "update_company_playbook", "OVERWRITE");
    expect((await as(otherAdmin, () => confirmTool("update_company_playbook", playbook(3000), "OVERWRITE"))).asked).toBe(true);
    expect(await stored()).toEqual({ revision: 3, target: 3000 });
    expect(text(await as(user, () => callTool("update_company_playbook", { ...playbook(4000), confirmation: stale.confirmation })))).toMatch(/^Not confirmed: the details changed/);
    expect(await stored()).toEqual({ revision: 3, target: 3000 });
  });
});

describe("bulk_import_orders: nothing is registered or queued until the browser approval; then one import", () => {
  const HEADER = "order_ref,order_date,customer,product,quantity";
  it("first call records nothing; after approval the second call registers the import (its first Neon write) once", { timeout: 180_000 }, async () => {
    const { user: admin, tenant } = await newCompany();
    const args = { csv: [HEADER, "BROWSER-1,2026-11-01,Harbor Mart,Black Tea 1kg,1", "BROWSER-2,2026-11-02,Harbor Mart,Black Tea 1kg,2"].join("\n") };
    const imports = () =>
      withOwnerRollback(async (c) => ({
        imports: Number((await c.query<{ n: string }>("SELECT count(*) AS n FROM public.imports WHERE org_id = $1", [admin.orgId])).rows[0]?.n),
        rows: Number((await c.query<{ n: string }>("SELECT count(*) AS n FROM public.import_rows WHERE org_id = $1", [admin.orgId])).rows[0]?.n),
      }));
    const watched = async () => Object.keys(await userStateFor(tenant).watches()).length;
    const nothing = async () => {
      expect(await imports()).toEqual({ imports: 0, rows: 0 });
      expect(await watched()).toBe(0);
    };

    await as(admin, async () => {
      const pending = await firstCall("bulk_import_orders", args);
      expect(pending).toMatchObject({ status: "approval_needed", total_rows: 2, queued_rows: 0, batches: 0 });
      expect(pending.import_id).toBeUndefined();
      await nothing();
      expect(text(await callTool("bulk_import_orders", { ...args, confirmation: pending.confirmation }))).toMatch(/^Not confirmed: the user has not approved it in the browser yet/);
      await nothing();

      await approveInBrowser(admin, pending, "bulk_import_orders", "IMPORT");
      await nothing(); // approving on the page records nothing by itself
      const started = await callTool("bulk_import_orders", { ...args, confirmation: pending.confirmation });
      expect(started.body.result?.isError, text(started)).not.toBe(true);
      expect(started.body.result?.structuredContent?.import_id).toMatch(/^IMP-[0-9A-F]{16}$/);
      expect((await imports()).imports).toBe(1);
      expect(text(await callTool("bulk_import_orders", { ...args, confirmation: pending.confirmation }))).toMatch(/^Not confirmed: that approval was already used/);
      expect((await imports()).imports).toBe(1);
    });
  });
});

describe("remove_member: the member stays until the browser approval; then exactly that membership is removed, once", () => {
  // The membership lives in the local D1 sign-in database here as in the offline test; what this
  // adds is the whole tool path against Neon (placement lookup, the audit rows) with a real token.
  it("first call and approval remove no one; the second call removes once; replay and a rejoined member are refused", { timeout: 180_000 }, async () => {
    const { user: admin } = await newCompany();
    const leaver = await connectNewUser(clientId, { chooseOrgId: admin.orgId, afterSignUp: (userId) => addMembership(admin.orgId, userId, "member").then(() => undefined) });
    const email = await emailOf(leaver.userId);
    const args = { email };
    const original = await membershipOf(admin.orgId, leaver.userId);
    expect(original?.role).toBe("member");
    const stays = async (membershipId: string | undefined) => {
      expect((await membershipOf(admin.orgId, leaver.userId))?.id).toBe(membershipId);
      expect((await as(leaver, () => mcpRaw("tools/list"))).status).toBe(200);
    };

    // First call: a link and a token, nobody removed.
    const pending = await as(admin, () => firstCall("remove_member", args));
    expect(pending).toMatchObject({ status: "approval_needed", email });
    await stays(original?.id);
    // The token straight back, before approval: refused, nobody removed.
    expect(text(await as(admin, () => callTool("remove_member", { ...args, confirmation: pending.confirmation })))).toMatch(/^Not confirmed: the user has not approved it in the browser yet/);
    await stays(original?.id);
    // Approving on the page changes nothing by itself.
    await approveInBrowser(admin, pending, "remove_member", email);
    await stays(original?.id);
    expect(await approvalStatus(admin, pending)).toBe("approved");

    // Second call: exactly that membership is removed, once; the member's next call is refused.
    const removed = await as(admin, () => callTool("remove_member", { ...args, confirmation: pending.confirmation }));
    expect(removed.body.result?.isError, text(removed)).not.toBe(true);
    expect(removed.body.result?.structuredContent).toMatchObject({ status: "removed", email });
    expect(await membershipOf(admin.orgId, leaver.userId)).toBeNull();
    expect((await as(leaver, () => mcpRaw("tools/list"))).status).toBe(401);
    expect(await approvalStatus(admin, pending)).toBe("used");

    // Replay with no membership: refused, nothing changes.
    const replay = await as(admin, () => callTool("remove_member", { ...args, confirmation: pending.confirmation }));
    expect(replay.body.result?.isError).toBe(true);
    expect(text(replay)).toMatch(/^Not confirmed: .*(details changed|already used)/);
    expect(await membershipOf(admin.orgId, leaver.userId)).toBeNull();

    // The member rejoins (a new membership): the old approval removes nothing.
    const rejoined = await addMembership(admin.orgId, leaver.userId, "member");
    const afterRejoin = await as(admin, () => callTool("remove_member", { ...args, confirmation: pending.confirmation }));
    expect(afterRejoin.body.result?.isError).toBe(true);
    expect(text(afterRejoin)).toMatch(/^Not confirmed: .*(details changed|already used)/);
    expect((await membershipOf(admin.orgId, leaver.userId))?.id).toBe(rejoined);

    // Stale before use: approved for the rejoined membership, which is replaced before the second
    // call. Refused, the newest membership stays, and the approval is not consumed.
    const stale = await as(admin, () => firstCall("remove_member", args));
    await approveInBrowser(admin, stale, "remove_member", email);
    await env.DB.prepare('DELETE FROM "member" WHERE "id" = ?1').bind(rejoined).run();
    const newest = await addMembership(admin.orgId, leaver.userId, "member");
    expect(text(await as(admin, () => callTool("remove_member", { ...args, confirmation: stale.confirmation })))).toMatch(/^Not confirmed: the details changed/);
    expect((await membershipOf(admin.orgId, leaver.userId))?.id).toBe(newest);
    expect(await approvalStatus(admin, stale)).toBe("approved");

    // Every call above went through the audit log on Neon: the pending and refused outcomes, one ok.
    const outcomes = await withOwnerRollback(async (c) =>
      (await c.query<{ outcome: string }>("SELECT outcome FROM public.audit_log WHERE org_id = $1 AND operation = 'remove_member' ORDER BY audit_id", [admin.orgId])).rows.map((r) => r.outcome),
    );
    expect(outcomes.filter((o) => o === "ok")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "pending:confirmation")).toHaveLength(2);
  });
});

describe("bulk_import_orders after the browser approval: through the local queue and the consumer to the end", () => {
  // The queue is Miniflare's LOCAL queue inside the test runtime (the same binding and consumer code
  // as production, not Cloudflare's queue service). The orders are written to Neon by the consumer.
  const HEADER = "order_ref,order_date,customer,product,quantity";
  type Status = { import_id: string; status: string; finished: boolean; rows_done: number; rows_failed: number; rows_pending: number };
  async function untilFinished(importId: string): Promise<Status | undefined> {
    let status: Status | undefined;
    for (let i = 0; i < 30 && status?.finished !== true; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
      status = (await callTool("get_import_status", { import_id: importId })).body.result?.structuredContent as Status;
    }
    return status;
  }

  it("the approved import records its orders once; a replay and the same file approved again record nothing twice", { timeout: 180_000 }, async () => {
    const { user: admin } = await newCompany();
    // Three good rows and one that fails the consumer's lookup (all four go in one queue message:
    // the producer puts up to 50 rows in each; import-flow.test.ts covers several messages).
    const args = {
      csv: [
        HEADER,
        "QUEUE-1,2026-11-01,Harbor Mart,Black Tea 1kg,1",
        "QUEUE-2,2026-11-02,Harbor Mart,Black Tea 1kg,2",
        "QUEUE-3,2026-11-03,Harbor Mart,Black Tea 1kg,3",
        "QUEUE-4,2026-11-04,Harbor Mart,Unicorn Milk,1",
      ].join("\n"),
    };
    const orders = () =>
      withOwnerRollback(async (c) =>
        (await c.query<{ order_ref: string }>("SELECT order_ref FROM public.orders WHERE org_id = $1 AND order_ref LIKE 'QUEUE-%' ORDER BY order_ref", [admin.orgId])).rows.map((r) => r.order_ref),
      );

    await as(admin, async () => {
      const pending = await firstCall("bulk_import_orders", args);
      expect(await orders()).toEqual([]);
      await approveInBrowser(admin, pending, "bulk_import_orders", "IMPORT");
      expect(await orders()).toEqual([]);

      const started = await callTool("bulk_import_orders", { ...args, confirmation: pending.confirmation });
      expect(started.body.result?.isError, text(started)).not.toBe(true);
      const importId = (started.body.result?.structuredContent as { import_id: string }).import_id;
      expect(importId).toMatch(/^IMP-[0-9A-F]{16}$/);

      // The consumer, fed by the local queue, settles every row.
      expect(await untilFinished(importId)).toMatchObject({ import_id: importId, status: "done", finished: true, rows_done: 3, rows_failed: 1, rows_pending: 0 });
      expect(await orders()).toEqual(["QUEUE-1", "QUEUE-2", "QUEUE-3"]);
      const rows = await withOwnerRollback(async (c) =>
        (await c.query<{ status: string; n: string }>("SELECT status, count(*) AS n FROM public.import_rows WHERE org_id = $1 AND import_id = $2 GROUP BY status ORDER BY status", [admin.orgId, importId])).rows.map((r) => [r.status, Number(r.n)]),
      );
      expect(rows).toEqual([["done", 3], ["failed", 1]]);

      // The same approval again: refused, no second import, no new order.
      expect(text(await callTool("bulk_import_orders", { ...args, confirmation: pending.confirmation }))).toMatch(/^Not confirmed: that approval was already used/);
      const importCount = async () =>
        withOwnerRollback(async (c) => Number((await c.query<{ n: string }>("SELECT count(*) AS n FROM public.imports WHERE org_id = $1", [admin.orgId])).rows[0]?.n));
      expect(await importCount()).toBe(1);

      // The same file, approved again as a new import: every row fails as already existing.
      const again = await firstCall("bulk_import_orders", args);
      await approveInBrowser(admin, again, "bulk_import_orders", "IMPORT");
      const second = await callTool("bulk_import_orders", { ...args, confirmation: again.confirmation });
      expect(second.body.result?.isError, text(second)).not.toBe(true);
      const secondId = (second.body.result?.structuredContent as { import_id: string }).import_id;
      expect(secondId).not.toBe(importId);
      expect(await untilFinished(secondId)).toMatchObject({ status: "done", finished: true, rows_done: 0, rows_failed: 4, rows_pending: 0 });
      expect(await orders()).toEqual(["QUEUE-1", "QUEUE-2", "QUEUE-3"]);
      expect(await importCount()).toBe(2);
    });
  });
});
