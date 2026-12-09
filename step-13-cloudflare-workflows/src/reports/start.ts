import { CLOSE_STALE_STARTS_SQL, INSERT_REPORT_SQL, MARK_START_FAILED_SQL, OPEN_REPORTS_SQL } from "../db/reports";
import { forTenant } from "../db/tenant-db";
import { tenantKey, toEnvelope, type Tenant } from "../tenant";
import type { ReportParams } from "./workflow";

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

export type StartedReport = { run_id: string; year: number; status: "started" | "failed"; reason: string | null };

/** RPT- and 16 hex characters from the platform's random source. */
export function newRunId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `RPT-${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

export async function startReport(tenant: Tenant, year: number, workflow: ReportStarter, options: { pageSize?: number } = {}): Promise<StartedReport> {
  const runId = newRunId();
  await forTenant(tenant, "write", async (db) => {
    // Close this user's starts that never got a Workflow, then count what is still open.
    await db.query(CLOSE_STALE_STARTS_SQL, [tenant.orgId, tenant.userId, NOT_STARTED_REASON]);
    const open = (await db.query<{ open: number }>(OPEN_REPORTS_SQL, [tenant.orgId, tenant.userId])).rows[0]?.open ?? 0;
    if (open >= MAX_OPEN_REPORTS) throw new TooManyOpenReports();
    await db.query(INSERT_REPORT_SQL, [tenant.orgId, runId, tenant.userId, tenant.requestId, year]);
  });

  const params: ReportParams = { envelope: toEnvelope(tenant), runId, year, ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }) };
  try {
    await workflow.create({ id: runId, params });
  } catch (error) {
    console.error("report workflow could not be created", { tenant: tenantKey(tenant, "report", runId), requestId: tenant.requestId, code: (error as Error).name });
    await forTenant(tenant, "write", (db) => db.query(MARK_START_FAILED_SQL, [tenant.orgId, runId, NOT_STARTED_REASON])).catch((markError: unknown) => {
      // Left "starting": shown as failed after STALE_START_SECONDS and closed on the next start.
      console.error("report start could not be marked failed", { tenant: tenantKey(tenant, "report", runId), code: (markError as Error).name });
    });
    return { run_id: runId, year, status: "failed", reason: NOT_STARTED_REASON };
  }
  return { run_id: runId, year, status: "started", reason: null };
}
