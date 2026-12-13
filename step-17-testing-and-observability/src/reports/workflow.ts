import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import * as z from "zod";
import { memberships } from "../auth";
import type { MembershipLookup } from "../auth/config";
import {
  BEGIN_RUN_SQL,
  CONFIRM_RUN_SQL,
  END_RUN_SQL,
  LOCK_REPORT_SQL,
  PROGRESS_SQL,
  PUBLISH_REPORT_SQL,
  REPORT_PAGE_ORDERS_SQL,
  REPORT_PAGE_TOTALS_SQL,
  SAVE_REPORT_SQL,
} from "../db/reports";
import { forEnvelope, neonPlacements, type TenantDb } from "../db/tenant-db";
import { SAFE_ID, TenantEnvelopeSchema, tenantKey, type PlacementLookup } from "../tenant";
import { buildSummary, PageLineSchema, periodOf, type PageLine, type ReportSummary } from "./summary";
import { safeCode } from "../security/safe-log";
import { consoleSink, emit, workflowRunRecord } from "../observability/log";
import { activeSpanIds } from "../observability/trace";

// Step 13: the generate_sales_report Workflow, defined and bound in the same Worker that serves
// /mcp (cloudflare.config.ts "exports", exported from src/index.ts). One instance per report; its id is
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
//
// Step 14: the same run, now also behind an MCP task (src/reports/tasks.ts). Three additions:
//   - a report longer than 12 months, started as a task, begins "awaiting_confirmation" (the task's
//     input_required). The run waits for the size_confirmation event that tasks/update sends, up to
//     24 hours, then re-checks, after the row lock, that the answer is the starter's own, that the
//     starter is STILL a member, and that the report was not cancelled meanwhile. Otherwise it ends
//     as cancelled with the reason, having read nothing;
//   - each page step writes its progress ("reading orders: page 3") for the task's statusMessage;
//   - tasks/cancel marks the row cancelled, then terminates the instance. Every step proceeds only
//     from the state it expects, so even a step already running when the cancel lands writes nothing.

export const APPROVAL_EVENT = "report_approval";
/** Step 14: what tasks/update sends when the user confirms a long report. */
export const CONFIRM_EVENT = "size_confirmation";
/** How long a long report waits for its confirmation before the task is cancelled. */
export const CONFIRM_TIMEOUT = "24 hours";
/** Reports longer than this many months ask the user to confirm first. */
export const CONFIRM_ABOVE_MONTHS = 12;
/** How long a saved report waits for an admin. Completed runs are kept 7 days on Workers Paid. */
export const APPROVAL_TIMEOUT = "7 days";
export const DEFAULT_PAGE_SIZE = 500;
/** 200 pages of 500 = 100,000 orders in a year; far below the 10,000-step limit per run. */
export const MAX_PAGES = 200;

// Step 14: new IDs carry 128 random bits (32 hex characters); step 13's 16-character IDs stay valid.
export const RunIdSchema = z
  .string()
  .regex(/^RPT-([0-9A-F]{16}|[0-9A-F]{32})$/, "A report ID looks like RPT- followed by 32 (or, for older reports, 16) characters 0-9 and A-F.");

export const ReportParamsSchema = z.object({
  envelope: TenantEnvelopeSchema,
  runId: RunIdSchema,
  year: z.number().int().min(2000).max(2100),
  /** Step 14: months covered, ending with December of `year`. Absent means 12 (the calendar year). */
  months: z.number().int().min(1).max(24).optional(),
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
// Step 14: why a task ended as cancelled. Each one is shown to the user as the task's statusMessage.
export const CANCELLED_REASON = "Cancelled: you cancelled this report, so its background run was stopped and nothing was saved.";
export const DECLINED_REASON = "Cancelled: you chose not to run this report, so nothing was read or saved.";
export const CONFIRM_EXPIRED_REASON = "Cancelled: the report was not confirmed within 24 hours, so nothing was read. Start it again if it is still needed.";
export const STARTER_REMOVED_REASON = "Cancelled: the person who started this report is no longer a member of the company, so it did not continue.";
export const BAD_CONFIRMATION_REASON = "Cancelled: the confirmation could not be matched to the person who started this report, so it did not continue.";

/** What tasks/update sends with CONFIRM_EVENT. The run re-checks the user and their membership itself. */
export const ConfirmationSchema = z.object({ decision: z.literal("accept"), userId: z.string().regex(SAFE_ID), requestId: z.string().min(1).max(64) });
export type Confirmation = z.infer<typeof ConfirmationSchema>;

export interface ReportDeps {
  memberships: MembershipLookup;
  placements: PlacementLookup;
}

/** Where a run stands after a step that may end it. */
export type RunOutcome = {
  status: "awaiting_confirmation" | "running" | "awaiting_approval" | "published" | "refused" | "expired" | "failed" | "cancelled" | "missing";
  reason: string | null;
};

/** The months a run covers (step 13 runs and tests leave it out: the calendar year). */
export const monthsOf = (params: ReportParams): number => params.months ?? 12;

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

type LockedReport = { created_by: string; year: number; months: number; status: string; confirm_state: string; reason: string | null };

/** Locks the run's report row. Null when it is not there or belongs to another user's run. */
async function lockReport(db: TenantDb, params: ReportParams): Promise<LockedReport | null> {
  const row = (await db.query<LockedReport>(LOCK_REPORT_SQL, [params.envelope.orgId, params.runId])).rows[0];
  if (row === undefined || row.created_by !== params.envelope.userId || row.year !== params.year || row.months !== monthsOf(params)) {
    console.error("report run refused: its envelope does not match a report in its company", logFields(params));
    return null;
  }
  return row;
}

const asOutcome = (row: LockedReport): RunOutcome => ({ status: row.status as RunOutcome["status"], reason: row.reason });

async function end(db: TenantDb, params: ReportParams, status: "refused" | "expired" | "failed" | "cancelled", stage: string, reason: string): Promise<RunOutcome> {
  await db.query(END_RUN_SQL, [params.envelope.orgId, params.runId, status, stage, reason]);
  return { status, reason };
}

/**
 * Step "begin". Only a report still "starting" (or a retried "running") goes on; a long report
 * started as a task says it is waiting for its confirmation (step 14).
 */
export function beginRun(params: ReportParams, deps: ReportDeps): Promise<RunOutcome> {
  return inCompany(params, deps, "write", async (db) => {
    const row = await lockReport(db, params);
    if (row === null) return { status: "missing", reason: null };
    if (row.status === "awaiting_confirmation") return { status: "awaiting_confirmation", reason: null };
    if (row.status !== "starting" && row.status !== "running") return asOutcome(row);
    await db.query(BEGIN_RUN_SQL, [params.envelope.orgId, params.runId]);
    return { status: "running", reason: null };
  });
}

/**
 * Step 14, step "apply confirmation": the run-time authority check for the size confirmation.
 * After the row lock, the answer must be the starter's own and the starter must STILL be a member;
 * the report must still be waiting (tasks/cancel may have won the race). Only then does it run.
 */
export function applyConfirmation(params: ReportParams, answer: unknown, deps: ReportDeps): Promise<RunOutcome> {
  return inCompany(params, deps, "write", async (db) => {
    const row = await lockReport(db, params);
    if (row === null) return { status: "missing", reason: null };
    if (row.status !== "awaiting_confirmation") return asOutcome(row);
    const parsed = ConfirmationSchema.safeParse(answer);
    if (!parsed.success || parsed.data.userId !== params.envelope.userId) {
      console.log("report cancelled at confirmation: answer not from the starter", logFields(params));
      return end(db, params, "cancelled", "cancelled", BAD_CONFIRMATION_REASON);
    }
    // Read after the lock, right before the write. A D1 error throws, and the step is retried.
    const starterRole = await deps.memberships.roleIn(params.envelope.userId, params.envelope.orgId);
    if (starterRole === null) {
      console.log("report cancelled at confirmation: starter no longer a member", logFields(params));
      return end(db, params, "cancelled", "cancelled", STARTER_REMOVED_REASON);
    }
    await db.query(CONFIRM_RUN_SQL, [params.envelope.orgId, params.runId]);
    return { status: "running", reason: null };
  });
}

/**
 * Step 14, step "confirmation expired": nobody answered in 24 hours. The starter's membership is
 * checked too, so a removed starter's task says why it really stopped.
 */
export function expireConfirmation(params: ReportParams, deps: ReportDeps): Promise<RunOutcome> {
  return inCompany(params, deps, "write", async (db) => {
    const row = await lockReport(db, params);
    if (row === null) return { status: "missing", reason: null };
    if (row.status !== "awaiting_confirmation") return asOutcome(row);
    const starterRole = await deps.memberships.roleIn(params.envelope.userId, params.envelope.orgId);
    return end(db, params, "cancelled", "cancelled", starterRole === null ? STARTER_REMOVED_REASON : CONFIRM_EXPIRED_REASON);
  });
}

/**
 * Step "read page n": the totals of one page of the period's orders, and where the next page
 * starts. Step 14: it also records "reading orders: page n" for the task's progress.
 */
export function readPage(params: ReportParams, afterOrderId: number, deps: ReportDeps, page = 1): Promise<{ lines: PageLine[]; next: number | null }> {
  const pageSize = params.pageSize ?? DEFAULT_PAGE_SIZE;
  const period = periodOf(params.year, monthsOf(params));
  return inCompany(params, deps, "write", async (db) => {
    const { orgId } = params.envelope;
    // Only while running: a cancelled report keeps its "cancelled" stage.
    await db.query(PROGRESS_SQL, [orgId, params.runId, `reading orders: page ${page}`]);
    const ids = (
      await db.query<{ order_id: number }>(REPORT_PAGE_ORDERS_SQL, [orgId, period.from, period.to, afterOrderId, pageSize])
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
    if (!["starting", "awaiting_confirmation", "running", "awaiting_approval"].includes(row.status)) return asOutcome(row);
    return end(db, params, status, status, reason);
  });
}

/** The run itself: the steps above, in order. Code outside step.do may run again on replay, so it only decides. */
export async function runReport(params: ReportParams, step: WorkflowStep, deps: ReportDeps): Promise<RunOutcome> {
  const begun = await step.do("begin", DB_STEP, () => beginRun(params, deps));
  if (begun.status !== "running" && begun.status !== "awaiting_confirmation") return begun;
  try {
    if (begun.status === "awaiting_confirmation") {
      // Step 14: a long report waits, using no CPU, for the user's answer through tasks/update.
      // An event sent before the run gets here is buffered by Workflows and delivered here.
      let answer: unknown;
      try {
        answer = (await step.waitForEvent<Confirmation>("wait for confirmation", { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT })).payload;
      } catch {
        // waitForEvent throws when it times out: nobody confirmed in time.
        return await step.do("confirmation expired", DB_STEP, () => expireConfirmation(params, deps));
      }
      const confirmed = await step.do("apply confirmation", DB_STEP, () => applyConfirmation(params, answer, deps));
      if (confirmed.status !== "running") return confirmed;
    }
    const pages: PageLine[][] = [];
    let after = 0;
    for (let n = 1; ; n += 1) {
      if (n > MAX_PAGES) throw new Error("too many orders for one report");
      const page = await step.do(`read page ${n}`, DB_STEP, () => readPage(params, after, deps, n));
      pages.push(page.lines);
      if (page.next === null) break;
      after = page.next;
    }
    const summary = await step.do("compute summary", async () => buildSummary(params.year, pages, monthsOf(params)));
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
    console.error("report run failed", { ...logFields(params), code: safeCode(error) });
    await step.do("record failure", DB_STEP, () => endRun(params, "failed", FAILED_REASON, deps)).catch(() => {});
    throw error;
  }
}

const workerDeps: ReportDeps = { memberships, placements: neonPlacements };

/** The class cloudflare.config.ts binds as SALES_REPORTS (Workflow "learn-mcp-step-17-sales-report"). */
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  override async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<RunOutcome> {
    // Malformed params can never become valid: fail at once, before any step.
    const params = ReportParamsSchema.parse(event.payload);
    // Step 17: one log line per invocation (a run that sleeps or waits is invoked again on resume,
    // so a run can log more than once). No span: an invocation can stop at a wait and never settle.
    emit(consoleSink, workflowRunRecord({
      workflow: "sales-report", orgId: params.envelope.orgId, requestId: params.envelope.requestId,
      producerTraceId: params.envelope.traceId, traceId: activeSpanIds()?.traceId, runId: params.runId,
    }));
    return runReport(params, step, workerDeps);
  }
}
