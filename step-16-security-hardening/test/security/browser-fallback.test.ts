import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { userStateFor } from "../../src/state/user-state";
import type { Tenant } from "../../src/tenant";
import { connectNewUser, registerClient, type SignedInUser } from "../auth-helpers";
import { callTool, confirmTool, useToken, type McpResponse, type ToolResult } from "../mcp";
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
