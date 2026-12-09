import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import * as z from "zod";
import { memberships } from "../auth";
import type { MembershipLookup } from "../auth/config";
import {
  BEGIN_RUN_SQL,
  END_RUN_SQL,
  LOCK_REPORT_SQL,
  PUBLISH_REPORT_SQL,
  REPORT_PAGE_ORDERS_SQL,
  REPORT_PAGE_TOTALS_SQL,
  SAVE_REPORT_SQL,
} from "../db/reports";
import { forEnvelope, neonPlacements, type TenantDb } from "../db/tenant-db";
import { SAFE_ID, TenantEnvelopeSchema, tenantKey, type PlacementLookup } from "../tenant";
import { buildSummary, PageLineSchema, type PageLine, type ReportSummary } from "./summary";

// Step 13: the generate_sales_report Workflow, defined and bound in the same Worker that serves
// /mcp (wrangler.jsonc "workflows", exported from src/index.ts). One instance per report; its id is
// the report's run_id. Each step.do below is a durable step: its result is saved, a finished step
// is not run again after a crash or redeploy, and a failed step is retried.
//
//   begin             "starting" -> "running" (stops if the report was closed meanwhile)
//   read page 1..n    the year's orders, 500 at a time by order id; saves each page's totals only
//   compute summary   adds the pages up (pure: the same pages always give the same report)
//   save report       re-checks the starter is still a member, then saves it -> "awaiting_approval"
//   wait for approval step.waitForEvent("report_approval"), up to 7 days, using no CPU meanwhile
//   publish           re-checks the approver is still an admin AND the starter still a member,
//                     then publishes; otherwise ends the run as refused, with the reason
//
// Idempotency: every write is a guarded UPDATE on the report's own row (WHERE status = the state
// it moves from), made under a row lock, so a retried step changes nothing the first try already
// changed. Reading pages writes nothing.
//
// Tenancy: the params carry the tenant envelope (orgId, userId, requestId). Every query runs
// through the tenant router (forEnvelope) in the envelope's company, under row-level security,
// in the database that company's placement names, read fresh by each step.
//
// The race that remains (as in step 12): roles live in D1 and reports in Neon, with no shared
// transaction. A demotion or removal landing in D1 after publish has read the role and before its
// Neon transaction commits (well under a second) does not stop that publish. The check is made
// as late as it can be: after the row lock, right before the write.

export const APPROVAL_EVENT = "report_approval";
/** How long a saved report waits for an admin. Completed runs are kept 7 days on Workers Paid. */
export const APPROVAL_TIMEOUT = "7 days";
export const DEFAULT_PAGE_SIZE = 500;
/** 200 pages of 500 = 100,000 orders in a year; far below the 10,000-step limit per run. */
export const MAX_PAGES = 200;

export const RunIdSchema = z.string().regex(/^RPT-[0-9A-F]{16}$/, "A report ID looks like RPT- followed by 16 characters 0-9 and A-F.");

export const ReportParamsSchema = z.object({
  envelope: TenantEnvelopeSchema,
  runId: RunIdSchema,
  year: z.number().int().min(2000).max(2100),
  /** Only the tests set a small page size, to read many pages from little data. */
  pageSize: z.number().int().min(1).max(1000).optional(),
});
export type ReportParams = z.infer<typeof ReportParamsSchema>;

/** What approve_report sends. The publish step re-checks this user's role itself. */
export const ApprovalSchema = z.object({ approverId: z.string().regex(SAFE_ID), requestId: z.string().min(1).max(64) });
export type Approval = z.infer<typeof ApprovalSchema>;

export const STARTER_GONE_REASON = "Stopped: the person who started this report is no longer a member of the company, so it was not saved or published.";
export const APPROVER_GONE_REASON = "Not published: the admin who approved it is no longer a member of the company. Another admin can start a new report.";
export const APPROVER_DEMOTED_REASON = "Not published: the person who approved it is no longer a company admin (only admins can approve). Start a new report and ask a current admin.";
export const BAD_APPROVAL_REASON = "Not published: the approval could not be read. Start a new report.";
export const EXPIRED_REASON = "Expired: no admin approved the report within 7 days. Start a new report if it is still needed.";
export const FAILED_REASON = "Failed: a step kept failing after several tries (the database may have been unavailable). Start a new report with start_sales_report.";

export interface ReportDeps {
  memberships: MembershipLookup;
  placements: PlacementLookup;
}

/** Where a run stands after a step that may end it. */
export type RunOutcome = { status: "running" | "awaiting_approval" | "published" | "refused" | "expired" | "failed" | "missing"; reason: string | null };

/** Database steps: up to 5 retries, 10 s, 20 s, 40 s ..., each attempt cut off after 2 minutes. */
const DB_STEP: WorkflowStepConfig = { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "2 minutes" };

function logFields(params: ReportParams) {
  return { tenant: tenantKey(params.envelope, "report", params.runId), requestId: params.envelope.requestId };
}

/** One transaction in the run's company, in the database its placement names now. */
async function inCompany<T>(params: ReportParams, deps: ReportDeps, access: "read" | "write", work: (db: TenantDb) => Promise<T>): Promise<T> {
  const placement = await deps.placements.placementOf(params.envelope.orgId);
  return forEnvelope(params.envelope, placement, access, work);
}

type LockedReport = { created_by: string; year: number; status: string; reason: string | null };

/** Locks the run's report row. Null when it is not there or belongs to another user's run. */
async function lockReport(db: TenantDb, params: ReportParams): Promise<LockedReport | null> {
  const row = (await db.query<LockedReport>(LOCK_REPORT_SQL, [params.envelope.orgId, params.runId])).rows[0];
  if (row === undefined || row.created_by !== params.envelope.userId || row.year !== params.year) {
    console.error("report run refused: its envelope does not match a report in its company", logFields(params));
    return null;
  }
  return row;
}

const asOutcome = (row: LockedReport): RunOutcome => ({ status: row.status as RunOutcome["status"], reason: row.reason });

async function end(db: TenantDb, params: ReportParams, status: "refused" | "expired" | "failed", stage: string, reason: string): Promise<RunOutcome> {
  await db.query(END_RUN_SQL, [params.envelope.orgId, params.runId, status, stage, reason]);
  return { status, reason };
}

/** Step "begin". Only a report still "starting" (or a retried "running") goes on. */
export function beginRun(params: ReportParams, deps: ReportDeps): Promise<RunOutcome> {
  return inCompany(params, deps, "write", async (db) => {
    const row = await lockReport(db, params);
    if (row === null) return { status: "missing", reason: null };
    if (row.status !== "starting" && row.status !== "running") return asOutcome(row);
    await db.query(BEGIN_RUN_SQL, [params.envelope.orgId, params.runId]);
    return { status: "running", reason: null };
  });
}

/** Step "read page n": the totals of one page of the year's orders, and where the next page starts. */
export function readPage(params: ReportParams, afterOrderId: number, deps: ReportDeps): Promise<{ lines: PageLine[]; next: number | null }> {
  const pageSize = params.pageSize ?? DEFAULT_PAGE_SIZE;
  return inCompany(params, deps, "read", async (db) => {
    const { orgId } = params.envelope;
    const ids = (
      await db.query<{ order_id: number }>(REPORT_PAGE_ORDERS_SQL, [orgId, `${params.year}-01-01`, `${params.year + 1}-01-01`, afterOrderId, pageSize])
    ).rows.map((r) => r.order_id);
    if (ids.length === 0) return { lines: [], next: null };
    type Raw = { kind: string; id: string; name: string; orders: number; units: number; cents: string };
    const raw = (await db.query<Raw>(REPORT_PAGE_TOTALS_SQL, [orgId, ids])).rows;
    const lines = raw.map((r) => PageLineSchema.parse({ ...r, cents: Number(r.cents) }));
    return { lines, next: ids.length < pageSize ? null : (ids[ids.length - 1] as number) };
  });
}

/** Step "save report": re-checks the starter, then saves. A retry after the save changes nothing. */
export function saveReport(params: ReportParams, summary: ReportSummary, deps: ReportDeps): Promise<RunOutcome> {
  return inCompany(params, deps, "write", async (db) => {
    const row = await lockReport(db, params);
    if (row === null) return { status: "missing", reason: null };
    if (row.status !== "running") return asOutcome(row);
    // Read after the lock, right before the write. A D1 error throws, and the step is retried.
    const starterRole = await deps.memberships.roleIn(params.envelope.userId, params.envelope.orgId);
    if (starterRole === null) {
      console.log("report refused at save: starter no longer a member", logFields(params));
      return end(db, params, "refused", "refused", STARTER_GONE_REASON);
    }
    await db.query(SAVE_REPORT_SQL, [params.envelope.orgId, params.runId, JSON.stringify(summary)]);
    return { status: "awaiting_approval", reason: null };
  });
}

/**
 * Step "publish": the run-time authority check. Right before publishing, and after the row lock,
 * the approver must STILL be an admin of the company and the starter STILL a member; the roles
 * captured when the approval was sent are not trusted. Otherwise the run ends as refused.
 */
export function publishReport(params: ReportParams, approval: unknown, deps: ReportDeps): Promise<RunOutcome> {
  return inCompany(params, deps, "write", async (db) => {
    const row = await lockReport(db, params);
    if (row === null) return { status: "missing", reason: null };
    if (row.status !== "awaiting_approval") return asOutcome(row);
    const parsed = ApprovalSchema.safeParse(approval);
    if (!parsed.success) return end(db, params, "refused", "refused", BAD_APPROVAL_REASON);
    const { orgId, userId } = params.envelope;
    const approverRole = await deps.memberships.roleIn(parsed.data.approverId, orgId);
    if (approverRole !== "admin") {
      console.log("report refused at publish: approver lost admin", { ...logFields(params), role: approverRole ?? "none" });
      return end(db, params, "refused", "refused", approverRole === null ? APPROVER_GONE_REASON : APPROVER_DEMOTED_REASON);
    }
    const starterRole = await deps.memberships.roleIn(userId, orgId);
    if (starterRole === null) {
      console.log("report refused at publish: starter no longer a member", logFields(params));
      return end(db, params, "refused", "refused", STARTER_GONE_REASON);
    }
    await db.query(PUBLISH_REPORT_SQL, [orgId, params.runId, parsed.data.approverId]);
    return { status: "published", reason: null };
  });
}

/** Ends an unfinished run (expired, or failed after a step ran out of retries). */
export function endRun(params: ReportParams, status: "expired" | "failed", reason: string, deps: ReportDeps): Promise<RunOutcome> {
  return inCompany(params, deps, "write", async (db) => {
    const row = await lockReport(db, params);
    if (row === null) return { status: "missing", reason: null };
    if (row.status !== "starting" && row.status !== "running" && row.status !== "awaiting_approval") return asOutcome(row);
    return end(db, params, status, status, reason);
  });
}

/** The run itself: the steps above, in order. Code outside step.do may run again on replay, so it only decides. */
export async function runReport(params: ReportParams, step: WorkflowStep, deps: ReportDeps): Promise<RunOutcome> {
  const begun = await step.do("begin", DB_STEP, () => beginRun(params, deps));
  if (begun.status !== "running") return begun;
  try {
    const pages: PageLine[][] = [];
    let after = 0;
    for (let n = 1; ; n += 1) {
      if (n > MAX_PAGES) throw new Error("too many orders for one report");
      const page = await step.do(`read page ${n}`, DB_STEP, () => readPage(params, after, deps));
      pages.push(page.lines);
      if (page.next === null) break;
      after = page.next;
    }
    const summary = await step.do("compute summary", async () => buildSummary(params.year, pages));
    const saved = await step.do("save report", DB_STEP, () => saveReport(params, summary, deps));
    if (saved.status !== "awaiting_approval") return saved;

    let approval: unknown;
    try {
      approval = (await step.waitForEvent<Approval>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT })).payload;
    } catch {
      // waitForEvent throws when it times out: nobody approved in time.
      return await step.do("expire", DB_STEP, () => endRun(params, "expired", EXPIRED_REASON, deps));
    }
    return await step.do("publish", DB_STEP, () => publishReport(params, approval, deps));
  } catch (error) {
    // A step ran out of retries. Record it on the report (best effort), then let the instance fail.
    console.error("report run failed", { ...logFields(params), code: (error as Error).name });
    await step.do("record failure", DB_STEP, () => endRun(params, "failed", FAILED_REASON, deps)).catch(() => {});
    throw error;
  }
}

const workerDeps: ReportDeps = { memberships, placements: neonPlacements };

/** The class wrangler.jsonc binds as SALES_REPORTS (Workflow "learn-mcp-step-13-sales-report"). */
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  override async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<RunOutcome> {
    // Malformed params can never become valid: fail at once, before any step.
    const params = ReportParamsSchema.parse(event.payload);
    return runReport(params, step, workerDeps);
  }
}
