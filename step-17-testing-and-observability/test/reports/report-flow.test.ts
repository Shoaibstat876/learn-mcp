import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { d1Memberships } from "../../src/auth/memberships";
import { SALES_TOTALS_SQL } from "../../src/db/orders";
import { neonPlacements } from "../../src/db/tenant-db";
import { NOT_STARTED_REASON, startReport, type ReportStarter } from "../../src/reports/start";
import type { ReportSummary } from "../../src/reports/summary";
import {
  APPROVER_DEMOTED_REASON,
  EXPIRED_REASON,
  FAILED_REASON,
  STARTER_GONE_REASON,
  beginRun,
  publishReport,
  saveReport,
  type ReportDeps,
  type ReportParams,
} from "../../src/reports/workflow";
import type { Tenant } from "../../src/tenant";
import { connectNewUser, registerClient, type SignedInUser } from "../auth-helpers";
import { callTool, callToolWithForm, confirmTool, useToken } from "../mcp";
// Step 16: approving, replacing, overwriting, importing and removing now need the typed word (confirmTool).
import { seedCompany, withOwnerRollback, withWriteClient } from "../sales-helpers";

// Step 13: the generate_sales_report Workflow end to end, against real Postgres (the step-17-test
// Neon branch, reset and migrated before the run), the local D1 sign-in database and the REAL
// Workflow running in the local Workers runtime (Miniflare). What is real and what is simulated:
//   - runs, steps, saved step results, waitForEvent and sendEvent are Cloudflare's local Workflows
//     engine, not mocks; the approval in the authority tests is sent by the real approve_report tool;
//   - the step failure, retry and approval-timeout tests use the Vitest plugin's Workflow
//     introspection to inject the failure or the timeout. They prove how the code handles them,
//     not that the deployed service behaves the same way (that is checked live, step D).
// None of these tests is live proof: they run locally, never against the deployed Worker.

const YEAR = 2026;
/** Polling a Workflow over a ~270 ms link to Neon: each step is several round trips. */
const RUN_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT = 300_000;

const deps: ReportDeps = { memberships: d1Memberships(env.DB), placements: neonPlacements };

let clientId: string;
afterEach(() => useToken(undefined));
beforeAll(async () => {
  clientId = await registerClient();
});

async function addMember(orgId: string, userId: string, role: "member" | "admin"): Promise<void> {
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

const setRole = (orgId: string, userId: string, role: "member" | "admin") =>
  env.DB.prepare('UPDATE "member" SET "role" = ?3 WHERE "organizationId" = ?1 AND "userId" = ?2').bind(orgId, userId, role).run();
const removeMember = (orgId: string, userId: string) =>
  env.DB.prepare('DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(orgId, userId).run();

/** A new user who is admin of their own new company, with the demo sales. */
async function newCompany(): Promise<{ user: SignedInUser; tenant: Tenant }> {
  const user = await connectNewUser(clientId);
  await seedCompany(user.orgId);
  return { user, tenant: tenantOf(user, "admin") };
}

/** A new user who joins `orgId` with `role`, connected to that company. */
async function newColleague(orgId: string, role: "member" | "admin"): Promise<{ user: SignedInUser; tenant: Tenant }> {
  const user = await connectNewUser(clientId, { chooseOrgId: orgId, afterSignUp: (userId) => addMember(orgId, userId, role) });
  return { user, tenant: tenantOf(user, role) };
}

function tenantOf(user: SignedInUser, role: "member" | "admin"): Tenant {
  return { userId: user.userId, orgId: user.orgId, role, tier: "shared", database: "HYPERDRIVE", requestId: crypto.randomUUID() };
}

type ReportRow = { status: string; stage: string; reason: string | null; approved_by: string | null; summary: ReportSummary | null; finished: boolean };

/** The report row as the owner (no row-level security), to see the truth. */
function rowOf(orgId: string, runId: string): Promise<ReportRow | null> {
  return withOwnerRollback(
    async (c) =>
      (
        await c.query<ReportRow>(
          "SELECT status, stage, reason, approved_by, summary, finished_at IS NOT NULL AS finished FROM public.reports WHERE org_id = $1 AND run_id = $2",
          [orgId, runId],
        )
      ).rows[0] ?? null,
  );
}

/** Polls the row until `done` says so (or fails the test after RUN_TIMEOUT_MS). */
async function waitForRow(orgId: string, runId: string, done: (row: ReportRow) => boolean): Promise<ReportRow> {
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  for (;;) {
    const row = await rowOf(orgId, runId);
    if (row !== null && done(row)) return row;
    if (Date.now() > deadline) throw new Error(`report ${runId} did not reach the expected state; last: ${row?.status ?? "no row"}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const ready = (row: ReportRow) => row.status === "awaiting_approval";
/** A Workflow instance waiting for its approval event: alive and not finished (see the first test). */
const PAUSED = ["running", "waiting"];
const finished = (row: ReportRow) => row.finished;

/** The year's totals straight from the orders, as get_sales_summary computes them. */
async function trueTotals(orgId: string): Promise<{ orders: number; units: number; revenue: string }> {
  return withOwnerRollback(async (c) => {
    const row = (await c.query<{ orders: number; units: number | null; revenue: string | null }>(SALES_TOTALS_SQL, [orgId, `${YEAR}-01-01`, `${YEAR}-12-31`])).rows[0];
    return { orders: row?.orders ?? 0, units: row?.units ?? 0, revenue: row?.revenue ?? "0.00" };
  });
}

const workflow = (): ReportStarter => env.SALES_REPORTS;

function structured<T>(response: Awaited<ReturnType<typeof callTool>>): T {
  return response.body.result?.structuredContent as T;
}

describe("a sales report run, start to publish, through the tools", () => {
  it("starts at once with a run ID, reads the year in pages, waits for approval, and publishes when an admin approves", { timeout: TEST_TIMEOUT }, async () => {
    const { user } = await newCompany();
    useToken(user.accessToken);

    const started = await callTool("start_sales_report", { year: YEAR });
    expect(started.body.result?.isError ?? false).toBe(false);
    const { run_id: runId, status } = structured<{ run_id: string; status: string }>(started);
    expect(status).toBe("started");
    // Step 14: 128 random bits, the same as a task ID.
    expect(runId).toMatch(/^RPT-[0-9A-F]{32}$/);

    await waitForRow(user.orgId, runId, ready);
    const waiting = structured<{ status: string; finished: boolean; summary: ReportSummary; next_step: string; workflow_status: string | null }>(
      await callTool("get_report_status", { run_id: runId }),
    );
    expect(waiting.status).toBe("awaiting_approval");
    expect(waiting.finished).toBe(false);
    // Paused in waitForEvent, not finished. The local engine reports such an instance as "running";
    // Cloudflare documents "waiting" for a hibernating one. Either way it is still alive and unfinished.
    expect(PAUSED).toContain(waiting.workflow_status);
    expect(waiting.next_step).toContain("approve_report");
    // The report matches the orders themselves.
    const truth = await trueTotals(user.orgId);
    expect(truth.orders).toBeGreaterThan(0);
    expect({ orders: waiting.summary.orders, units: waiting.summary.units, revenue: waiting.summary.revenue }).toEqual(truth);
    expect(waiting.summary.by_month).toHaveLength(12);

    const approved = await confirmTool("approve_report", { run_id: runId }, "PUBLISH");
    expect(approved.asked).toBe(true);
    expect(structured<{ approval_sent: boolean }>(approved).approval_sent).toBe(true);
    const row = await waitForRow(user.orgId, runId, finished);
    expect({ status: row.status, approved_by: row.approved_by, reason: row.reason }).toEqual({ status: "published", approved_by: user.userId, reason: null });

    const done = structured<{ status: string; finished: boolean; summary: ReportSummary | null }>(await callTool("get_report_status", {}));
    expect({ status: done.status, finished: done.finished, orders: done.summary?.orders }).toEqual({ status: "published", finished: true, orders: truth.orders });
    // A second approval changes nothing.
    // (Refused as already published, before any question: confirming again can't publish twice.)
    const again = await confirmTool("approve_report", { run_id: runId }, "PUBLISH");
    expect({ asked: again.asked, isError: again.body.result?.isError }).toEqual({ asked: false, isError: true });
  });
});

describe("pagination and totals", () => {
  it("many small pages give exactly the same report as one large page, and both match the orders", { timeout: TEST_TIMEOUT }, async () => {
    const { tenant } = await newCompany();
    const small = await startReport(tenant, YEAR, workflow(), { pageSize: 7 });
    const large = await startReport(tenant, YEAR, workflow(), { pageSize: 1000 });
    const a = (await waitForRow(tenant.orgId, small.run_id, ready)).summary as ReportSummary;
    const b = (await waitForRow(tenant.orgId, large.run_id, ready)).summary as ReportSummary;
    expect(a.pages_read).toBeGreaterThan(5);
    expect(b.pages_read).toBe(1);
    const { pages_read: _a, ...restA } = a;
    const { pages_read: _b, ...restB } = b;
    expect(restA).toEqual(restB);
    expect({ orders: a.orders, units: a.units, revenue: a.revenue }).toEqual(await trueTotals(tenant.orgId));
    // The months add up to the year.
    const monthOrders = a.by_month.reduce((sum, m) => sum + m.orders, 0);
    const monthCents = a.by_month.reduce((sum, m) => sum + Math.round(Number(m.revenue) * 100), 0);
    expect({ orders: monthOrders, cents: monthCents }).toEqual({ orders: a.orders, cents: Math.round(Number(a.revenue) * 100) });
  });
});

describe("retries and failures (injected with Workflow introspection, locally)", () => {
  it("a step that fails twice is retried and the run still produces the right report", { timeout: TEST_TIMEOUT }, async () => {
    const { tenant } = await newCompany();
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: "read page 1" }, new Error("Neon timeout"), 2);
      });
      const started = await startReport(tenant, YEAR, workflow());
      const row = await waitForRow(tenant.orgId, started.run_id, ready);
      expect({ orders: row.summary?.orders, revenue: row.summary?.revenue }).toEqual({ orders: (await trueTotals(tenant.orgId)).orders, revenue: (await trueTotals(tenant.orgId)).revenue });
    } finally {
      await introspector.dispose();
    }
  });

  it("a step that keeps failing ends the run as failed, with a reason and what to do next", { timeout: TEST_TIMEOUT }, async () => {
    const { user, tenant } = await newCompany();
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: "read page 1" }, new Error("Neon timeout"));
      });
      const started = await startReport(tenant, YEAR, workflow());
      const row = await waitForRow(tenant.orgId, started.run_id, finished);
      expect({ status: row.status, reason: row.reason, summary: row.summary }).toEqual({ status: "failed", reason: FAILED_REASON, summary: null });
      useToken(user.accessToken);
      const status = structured<{ status: string; next_step: string }>(await callTool("get_report_status", { run_id: started.run_id }));
      expect(status.status).toBe("failed");
      expect(status.next_step).toContain("start_sales_report");
    } finally {
      await introspector.dispose();
    }
  });

  it("a report nobody approves in time expires, and is never published", { timeout: TEST_TIMEOUT }, async () => {
    const { tenant } = await newCompany();
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      await introspector.modifyAll(async (m) => {
        await m.forceEventTimeout({ name: "wait for approval" });
      });
      const started = await startReport(tenant, YEAR, workflow());
      const row = await waitForRow(tenant.orgId, started.run_id, finished);
      expect({ status: row.status, reason: row.reason, approved_by: row.approved_by }).toEqual({ status: "expired", reason: EXPIRED_REASON, approved_by: null });
    } finally {
      await introspector.dispose();
    }
  });
});

describe("authority at run time: re-checked right before publishing", () => {
  // The publish step locks the report row, THEN reads the roles from D1. Holding that row lock
  // (as the branch owner) while the approval is sent and the role changes makes the order certain:
  // approval while still an admin -> role change -> publish step reads the new role.
  async function approveThenChange(owner: { orgId: string }, runId: string, approverToken: string, change: () => Promise<unknown>): Promise<void> {
    await withWriteClient(async (c) => {
      await c.query("SELECT 1 FROM public.reports WHERE org_id = $1 AND run_id = $2 FOR UPDATE", [owner.orgId, runId]);
      useToken(approverToken);
      const approved = await confirmTool("approve_report", { run_id: runId }, "PUBLISH");
      // The approver passed approve_report's own admin check: the approval really was sent.
      expect(structured<{ approval_sent: boolean }>(approved).approval_sent).toBe(true);
      await change();
    }); // COMMIT releases the lock; the waiting publish step goes on
  }

  it("the approver is demoted between approval and publish: the report is refused, not published", { timeout: TEST_TIMEOUT }, async () => {
    const owner = await newCompany();
    const approver = await newColleague(owner.user.orgId, "admin");
    const started = await startReport(owner.tenant, YEAR, workflow());
    await waitForRow(owner.user.orgId, started.run_id, ready);

    await approveThenChange(owner.user, started.run_id, approver.user.accessToken, () => setRole(owner.user.orgId, approver.user.userId, "member"));

    const row = await waitForRow(owner.user.orgId, started.run_id, finished);
    expect({ status: row.status, reason: row.reason, approved_by: row.approved_by }).toEqual({ status: "refused", reason: APPROVER_DEMOTED_REASON, approved_by: null });
  });

  it("the starter is removed from the company between approval and publish: the report is refused", { timeout: TEST_TIMEOUT }, async () => {
    const owner = await newCompany();
    const starter = await newColleague(owner.user.orgId, "member");
    useToken(starter.user.accessToken);
    const runId = structured<{ run_id: string }>(await callTool("start_sales_report", { year: YEAR })).run_id;
    await waitForRow(owner.user.orgId, runId, ready);

    await approveThenChange(owner.user, runId, owner.user.accessToken, () => removeMember(owner.user.orgId, starter.user.userId));

    const row = await waitForRow(owner.user.orgId, runId, finished);
    expect({ status: row.status, reason: row.reason, approved_by: row.approved_by }).toEqual({ status: "refused", reason: STARTER_GONE_REASON, approved_by: null });
  });
});

describe("Step 16: approve_report is sent only after the admin types PUBLISH (SECURITY.md, section 6)", () => {
  it("a declined, mistyped, other admin's or reused approval sends nothing; only the typed word publishes", { timeout: TEST_TIMEOUT }, async () => {
    const owner = await newCompany();
    const otherAdmin = await newColleague(owner.user.orgId, "admin");
    const started = await startReport(owner.tenant, YEAR, workflow());
    await waitForRow(owner.user.orgId, started.run_id, ready);
    const args = { run_id: started.run_id };
    const stillWaiting = async () => {
      expect((await rowOf(owner.user.orgId, started.run_id))?.status).toBe("awaiting_approval");
      expect(PAUSED).toContain((await (await env.SALES_REPORTS.get(started.run_id)).status()).status);
    };
    const ask = async () => {
      const asked = await callToolWithForm("approve_report", args);
      expect(asked.body.result?.resultType).toBe("input_required");
      return asked.body.result?.requestState as string;
    };
    const text = (r: Awaited<ReturnType<typeof callToolWithForm>>) => r.body.result?.content?.[0]?.text ?? "";

    useToken(owner.user.accessToken);
    // A client without the form gets only a browser-approval link (issue #35): nothing is sent.
    expect((await callTool("approve_report", args)).body.result?.content[0]?.text).toMatch(/^Approval needed:/);
    await stillWaiting();
    // Declined, then mistyped.
    expect(text(await callToolWithForm("approve_report", args, { requestState: await ask(), form: { action: "decline" } }))).toContain("you cancelled");
    expect(text(await callToolWithForm("approve_report", args, { requestState: await ask(), form: { action: "accept", typed: "publish it" } }))).toContain("did not match");
    await stillWaiting();
    // The owner's question, answered by another admin of the same company.
    const ownersState = await ask();
    useToken(otherAdmin.user.accessToken);
    expect(text(await callToolWithForm("approve_report", args, { requestState: ownersState, form: { action: "accept", typed: "PUBLISH" } }))).toContain("given to someone else");
    await stillWaiting();
    // The owner types PUBLISH: the approval is sent and the run publishes, approved by the owner.
    useToken(owner.user.accessToken);
    const approved = await callToolWithForm("approve_report", args, { requestState: ownersState, form: { action: "accept", typed: "PUBLISH" } });
    expect(structured<{ approval_sent: boolean }>(approved).approval_sent).toBe(true);
    // The same answer again is refused before anything is sent: as already used (single use) or, if
    // the run has published by then, as already published. Either way nothing is sent twice.
    expect(text(await callToolWithForm("approve_report", args, { requestState: ownersState, form: { action: "accept", typed: "PUBLISH" } }))).toMatch(/already used|already published/);
    const row = await waitForRow(owner.user.orgId, started.run_id, finished);
    expect({ status: row.status, approved_by: row.approved_by }).toEqual({ status: "published", approved_by: owner.user.userId });
  });
});

describe("Step 16 (issue #35): approve_report through the browser approval, for a client without the form", () => {
  it("the first call sends nothing; the second call, after the admin approves on the page, sends the approval once", { timeout: TEST_TIMEOUT }, async () => {
    const owner = await newCompany();
    const started = await startReport(owner.tenant, YEAR, workflow());
    await waitForRow(owner.user.orgId, started.run_id, ready);
    const args = { run_id: started.run_id };
    const stillWaiting = async () => {
      expect((await rowOf(owner.user.orgId, started.run_id))?.status).toBe("awaiting_approval");
      expect(PAUSED).toContain((await (await env.SALES_REPORTS.get(started.run_id)).status()).status);
    };
    const text = (r: Awaited<ReturnType<typeof callTool>>) => r.body.result?.content?.[0]?.text ?? "";

    useToken(owner.user.accessToken);
    const first = await callTool("approve_report", args);
    expect(text(first)).toMatch(/^Approval needed: Approve sales report/);
    const pending = structured<{ approval_sent: boolean; approval_url: string; confirmation: string }>(first);
    expect(pending.approval_sent).toBe(false);
    await stillWaiting();
    // The token sent straight back, as a steered model would: nothing is sent.
    expect(text(await callTool("approve_report", { ...args, confirmation: pending.confirmation }))).toMatch(/^Not confirmed: the user has not approved it in the browser yet/);
    await stillWaiting();
    // The owner approves on the page, signed in with their own Better Auth session.
    const id = new URL(pending.approval_url).searchParams.get("id") ?? "";
    expect(await owner.user.browser.getJson(`/api/approvals/${id}`)).toMatchObject({ tool: "approve_report", word: "PUBLISH", status: "pending" });
    expect(await owner.user.browser.postJson(`/api/approvals/${id}`, { decision: "approve", typed: "PUBLISH" })).toMatchObject({ status: "approved" });
    await stillWaiting(); // approving on the page sends nothing by itself
    const approved = await callTool("approve_report", { ...args, confirmation: pending.confirmation });
    expect(structured<{ approval_sent: boolean }>(approved).approval_sent).toBe(true);
    // Reused: refused before anything is sent (already used, or already published).
    expect(text(await callTool("approve_report", { ...args, confirmation: pending.confirmation }))).toMatch(/already used|already published/);
    const row = await waitForRow(owner.user.orgId, started.run_id, finished);
    expect({ status: row.status, approved_by: row.approved_by }).toEqual({ status: "published", approved_by: owner.user.userId });
  });
});

describe("tenant isolation and who may see or approve a report", () => {
  it("another company's admin can neither see nor approve the run, and a member cannot approve or see a colleague's report", { timeout: TEST_TIMEOUT }, async () => {
    const owner = await newCompany();
    const member = await newColleague(owner.user.orgId, "member");
    const outsider = await newCompany();
    const started = await startReport(owner.tenant, YEAR, workflow());
    await waitForRow(owner.user.orgId, started.run_id, ready);

    useToken(outsider.user.accessToken);
    const seen = await callTool("get_report_status", { run_id: started.run_id });
    expect(seen.body.result?.isError).toBe(true);
    expect(seen.body.result?.content[0]?.text).toContain("No report");
    const approved = await callTool("approve_report", { run_id: started.run_id });
    expect(approved.body.result?.isError).toBe(true);
    expect(approved.body.result?.content[0]?.text).toContain("was found in your company");

    useToken(member.user.accessToken);
    expect((await callTool("get_report_status", { run_id: started.run_id })).body.result?.isError).toBe(true);
    expect((await callTool("approve_report", { run_id: started.run_id })).body.result?.content[0]?.text).toContain("403 Forbidden");

    // Nothing reached the run: it is still waiting for an approval.
    expect((await rowOf(owner.user.orgId, started.run_id))?.status).toBe("awaiting_approval");
    expect(PAUSED).toContain((await (await env.SALES_REPORTS.get(started.run_id)).status()).status);
  });

  it("a run whose params name another user than the report's starter does nothing", { timeout: TEST_TIMEOUT }, async () => {
    const owner = await newCompany();
    const runId = "RPT-00000000000000B1";
    await withWriteClient((c) => c.query("INSERT INTO public.reports (org_id, run_id, created_by, request_id, year) VALUES ($1, $2, $3, 'test', $4)", [owner.user.orgId, runId, owner.user.userId, YEAR]));
    const forged: ReportParams = { envelope: { orgId: owner.user.orgId, userId: "someone-else", requestId: "forged" }, runId, year: YEAR };
    expect(await beginRun(forged, deps)).toEqual({ status: "missing", reason: null });
    expect((await rowOf(owner.user.orgId, runId))?.status).toBe("starting");
  });
});

describe("no report is left pending forever", () => {
  it("a Workflow that cannot be created leaves the report failed with a reason, not pending", { timeout: TEST_TIMEOUT }, async () => {
    const { tenant } = await newCompany();
    const broken: ReportStarter = { create: async () => { throw new Error("workflows unavailable"); } };
    const started = await startReport(tenant, YEAR, broken);
    expect(started).toMatchObject({ status: "failed", reason: NOT_STARTED_REASON });
    expect(await rowOf(tenant.orgId, started.run_id)).toMatchObject({ status: "failed", reason: NOT_STARTED_REASON, finished: true });
  });

  it("a start that never got its Workflow is shown as failed after 10 minutes and closed by the next start", { timeout: TEST_TIMEOUT }, async () => {
    const { user, tenant } = await newCompany();
    const runId = "RPT-00000000000000C1";
    await withWriteClient((c) =>
      c.query("INSERT INTO public.reports (org_id, run_id, created_by, request_id, year, created_at) VALUES ($1, $2, $3, 'test', $4, now() - interval '11 minutes')", [user.orgId, runId, user.userId, YEAR]),
    );
    useToken(user.accessToken);
    const shown = structured<{ status: string; reason: string }>(await callTool("get_report_status", { run_id: runId }));
    expect(shown).toMatchObject({ status: "failed", reason: NOT_STARTED_REASON });
    expect((await rowOf(user.orgId, runId))?.status).toBe("starting"); // the status tool only reads
    await startReport(tenant, YEAR, workflow());
    expect(await rowOf(user.orgId, runId)).toMatchObject({ status: "failed", reason: NOT_STARTED_REASON });
  });
});

describe("each writing step is safe to repeat", () => {
  async function savedRun(): Promise<{ owner: Awaited<ReturnType<typeof newCompany>>; params: ReportParams }> {
    const owner = await newCompany();
    const runId = `RPT-${crypto.randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`;
    await withWriteClient((c) =>
      c.query("INSERT INTO public.reports (org_id, run_id, created_by, request_id, year, status, stage) VALUES ($1, $2, $3, 'test', $4, 'running', 'reading orders')", [owner.user.orgId, runId, owner.user.userId, YEAR]),
    );
    return { owner, params: { envelope: { orgId: owner.user.orgId, userId: owner.user.userId, requestId: "test" }, runId, year: YEAR } };
  }
  const summary = (orders: number): ReportSummary => ({
    year: YEAR, orders, units: orders, revenue: `${orders}.00`, by_month: [], top_products: [], top_customers: [], products_sold: 0, customers_buying: 0, pages_read: 1,
  });

  it("save: a retried save keeps the first result", { timeout: TEST_TIMEOUT }, async () => {
    const { owner, params } = await savedRun();
    expect(await saveReport(params, summary(1), deps)).toEqual({ status: "awaiting_approval", reason: null });
    expect(await saveReport(params, summary(2), deps)).toEqual({ status: "awaiting_approval", reason: null });
    expect((await rowOf(owner.user.orgId, params.runId))?.summary?.orders).toBe(1);
  });

  it("publish: a retried publish publishes once and keeps the first approver", { timeout: TEST_TIMEOUT }, async () => {
    const { owner, params } = await savedRun();
    const second = await newColleague(owner.user.orgId, "admin");
    await saveReport(params, summary(1), deps);
    expect(await publishReport(params, { approverId: owner.user.userId, requestId: "a" }, deps)).toEqual({ status: "published", reason: null });
    expect(await publishReport(params, { approverId: second.user.userId, requestId: "b" }, deps)).toEqual({ status: "published", reason: null });
    expect((await rowOf(owner.user.orgId, params.runId))?.approved_by).toBe(owner.user.userId);
  });
});
