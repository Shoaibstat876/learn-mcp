import { CLOSE_STALE_CONFIRMATIONS_SQL, CLOSE_STALE_STARTS_SQL, INSERT_REPORT_SQL, MARK_START_FAILED_SQL, OPEN_REPORTS_SQL } from "../db/reports";
import { forTenant } from "../db/tenant-db";
import { tenantKey, toEnvelope, type Tenant } from "../tenant";
import { CONFIRM_ABOVE_MONTHS, CONFIRM_EXPIRED_REASON, type ReportParams } from "./workflow";
import { safeCode } from "../security/safe-log";
import { withSpan } from "../observability/trace";

// Step 13: starting a report. The report row is written FIRST, in its own committed transaction,
// and only then is the Workflow instance created with the same id, so every instance has a row
// (the run's first step finds it) and no tool ever trusts an instance it cannot find a row for.
//
// The other way round, a row without an instance, is what this file guards against:
//   - create() fails: the row is marked failed at once, with a reason;
//   - marking it failed fails too, or the Worker stops between the two: the row stays "starting".
//     get_report_status shows such a row as failed after 10 minutes, and the user's next
//     start_sales_report closes it for good (CLOSE_STALE_STARTS_SQL). If its instance does start
//     late, the run's first step sees the row is no longer "starting" and does nothing.
// So no report can stay pending forever.
//
// Step 14: the same start serves generate_sales_report. Started as an MCP task, the row also holds
// the task's expiry, and a report longer than 12 months starts "awaiting_confirmation" with the
// key the client answers through tasks/update. Started through the fallback, a long report must
// already be confirmed by the user (the tool's second call), and the row records that.

/** At most this many unfinished reports per user, so one person can't fill the account's instances. */
export const MAX_OPEN_REPORTS = 5;
/** A row still "starting" after this long never got its Workflow. */
export const STALE_START_SECONDS = 600;
export const NOT_STARTED_REASON = "Failed: the background job for this report could not be started. Start a new report with start_sales_report.";

/** The part of the Workflow binding that starting needs (the tests pass one that fails). */
export interface ReportStarter {
  create(options: { id: string; params: ReportParams }): Promise<unknown>;
}

export class TooManyOpenReports extends Error {}

/** Step 14: a task handle stays usable for 7 days (its ttlMs), as long as a finished run is kept. */
export const TASK_TTL_SECONDS = 7 * 24 * 60 * 60;
/** The inputRequests key a long report's confirmation is asked and answered under. */
export const CONFIRM_INPUT_KEY = "confirm-size-1";

export type StartedReport = { run_id: string; year: number; months: number; status: "started" | "awaiting_confirmation" | "failed"; reason: string | null };

export interface StartOptions {
  pageSize?: number;
  /** Months covered, ending with December of the year (default 12). */
  months?: number;
  /** Started as an MCP task: the row gets a task expiry, and a long report asks for confirmation. */
  asTask?: boolean;
}

/** RPT- and 32 hex characters (128 bits) from the platform's random source. */
export function newRunId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `RPT-${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

export async function startReport(tenant: Tenant, year: number, workflow: ReportStarter, options: StartOptions = {}): Promise<StartedReport> {
  const runId = newRunId();
  const months = options.months ?? 12;
  const asTask = options.asTask === true;
  const long = months > CONFIRM_ABOVE_MONTHS;
  // A long task waits for its answer; a long fallback start was confirmed in the tool's second call.
  const status = long && asTask ? "awaiting_confirmation" : "starting";
  const confirmState = !long ? "none" : asTask ? "pending" : "accepted";
  await forTenant(tenant, "write", async (db) => {
    // Close this user's starts that never got a Workflow, then count what is still open.
    await db.query(CLOSE_STALE_STARTS_SQL, [tenant.orgId, tenant.userId, NOT_STARTED_REASON]);
    await db.query(CLOSE_STALE_CONFIRMATIONS_SQL, [tenant.orgId, tenant.userId, CONFIRM_EXPIRED_REASON]);
    const open = (await db.query<{ open: number }>(OPEN_REPORTS_SQL, [tenant.orgId, tenant.userId])).rows[0]?.open ?? 0;
    if (open >= MAX_OPEN_REPORTS) throw new TooManyOpenReports();
    await db.query(INSERT_REPORT_SQL, [
      tenant.orgId, runId, tenant.userId, tenant.requestId, year, months, asTask, status, confirmState, long ? CONFIRM_INPUT_KEY : null, TASK_TTL_SECONDS,
    ]);
  });

  const params: ReportParams = {
    envelope: toEnvelope(tenant),
    runId,
    year,
    ...(months === 12 ? {} : { months }),
    ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
  };
  try {
    // Step 17: the Workflow run starts a NEW trace; params.envelope carries this trace's ids to it.
    await withSpan("workflow.create sales-report", { attributes: { "workflow.name": "sales-report", "tenant.org_id": tenant.orgId, "request.id": tenant.requestId } }, () =>
      workflow.create({ id: runId, params }),
    );
  } catch (error) {
    console.error("report workflow could not be created", { tenant: tenantKey(tenant, "report", runId), requestId: tenant.requestId, code: safeCode(error) });
    await forTenant(tenant, "write", (db) => db.query(MARK_START_FAILED_SQL, [tenant.orgId, runId, NOT_STARTED_REASON])).catch((markError: unknown) => {
      // Left "starting": shown as failed after STALE_START_SECONDS and closed on the next start.
      console.error("report start could not be marked failed", { tenant: tenantKey(tenant, "report", runId), code: safeCode(markError) });
    });
    return { run_id: runId, year, months, status: "failed", reason: NOT_STARTED_REASON };
  }
  return { run_id: runId, year, months, status: status === "awaiting_confirmation" ? "awaiting_confirmation" : "started", reason: null };
}
