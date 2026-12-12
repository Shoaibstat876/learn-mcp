import { env } from "cloudflare:workers";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { memberships } from "../auth";
import { REPORT_FOR_CALLER_SQL } from "../db/reports";
import { databaseUnavailable, forTenant } from "../db/tenant-db";
import { MAX_OPEN_REPORTS, NOT_STARTED_REASON, STALE_START_SECONDS, startReport, TooManyOpenReports, type ReportStarter } from "../reports/start";
import { canUseTasks, getTask, registerTaskMethods, type TaskWorkflow } from "../reports/tasks";
import { createTaskResult, firstMonth } from "../reports/task-view";
import { ReportSummarySchema, summaryLines, type ReportSummary } from "../reports/summary";
import { APPROVAL_EVENT, CONFIRM_ABOVE_MONTHS, RunIdSchema, type Approval } from "../reports/workflow";
import { readLimitError, writeLimitError } from "../state/rate-limit";
import { tenantKey, type Tenant } from "../tenant";
import { WIDGET_URIS } from "../widgets/resources";
import { ApprovalPendingFields, ConfirmationArgument, confirmOrAsk } from "../security/confirmations";
import { safeCode } from "../security/safe-log";

// Step 13: the three tools that drive the generate_sales_report Workflow (src/reports/workflow.ts).
// start_sales_report returns a run ID at once; get_report_status and approve_report find the
// report row FIRST, under row-level security in the caller's company, and only then touch the
// Workflow instance with that id. A run ID from another company is "not found", exactly like one
// that never existed, and its instance is never looked up.
//
// Step 14 adds generate_sales_report, the same report started as an MCP task: for a 2026-07-28
// request that declares the Tasks extension it answers at once with a task handle (the Workflow
// instance ID), and the client follows it with tasks/get, answers it with tasks/update and stops
// it with tasks/cancel (src/reports/tasks.ts). For any other client (no Tasks, or a 2025-era
// request even if it names Tasks) it starts the same run and answers like start_sales_report, so
// get_report_status follows it. Both paths show the TaskStatus screen where MCP Apps is supported.

/** What the tools need from the Workflow binding (the tests pass their own for start failures). */
export interface ReportWorkflow extends ReportStarter {
  get(id: string): Promise<{
    status(): Promise<{ status: string }>;
    sendEvent(event: { type: string; payload: Approval }): Promise<void>;
  }>;
}

const STATUSES = ["starting", "awaiting_confirmation", "running", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"] as const;

export const StartReportInput = z.object({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("The calendar year to report on, for example 2026. Leave out for the current year (UTC)."),
});

export const StartReportOutput = z.object({
  run_id: z.string(),
  year: z.number().int(),
  status: z.enum(["started", "failed"]),
  reason: z.string().nullable(),
});

export const ReportStatusInput = z.object({
  run_id: RunIdSchema.optional().describe("The run ID start_sales_report returned. Leave out for your most recent report."),
});

export const GenerateReportInput = z.object({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("The year the report ends with (it ends in December of this year). Leave out for the current year (UTC)."),
  months: z
    .number()
    .int()
    .min(1)
    .max(24)
    .optional()
    .describe(`How many months the report covers, ending with December of the year: 12 (the default) is the calendar year. More than ${CONFIRM_ABOVE_MONTHS} needs the user's confirmation.`),
  confirm_large_report: z
    .boolean()
    .optional()
    .describe(
      `Only for a report over ${CONFIRM_ABOVE_MONTHS} months when your client does not support MCP Tasks: set true only after the user has ` +
        "confirmed the size in the chat. With Tasks the client asks the user itself and this is ignored.",
    ),
});

export const ReportStatusOutput = z.object({
  run_id: z.string(),
  year: z.number().int(),
  months: z.number().int().describe("Months covered, ending with December of the year"),
  status: z.enum(STATUSES),
  stage: z.string().describe("The step the run is on, in words"),
  finished: z.boolean(),
  started_by_you: z.boolean(),
  workflow_status: z.string().nullable().describe("The Cloudflare Workflow instance's own status, when it was looked up"),
  reason: z.string().nullable(),
  summary: ReportSummarySchema.nullable().describe("The report, once it is saved (waiting for approval) or published"),
  created_at: z.string(),
  finished_at: z.string().nullable(),
  next_step: z.string(),
});
export type ReportStatus = z.infer<typeof ReportStatusOutput>;

export const ApproveReportInput = z.object({
  run_id: RunIdSchema.describe("The run ID of a report in your company that is waiting for approval."),
  confirmation: ConfirmationArgument,
});

export const ApproveReportOutput = z.object({ run_id: z.string(), approval_sent: z.boolean(), ...ApprovalPendingFields });

type Row = {
  run_id: string;
  year: number;
  months: number;
  status: (typeof STATUSES)[number];
  stage: string;
  summary: ReportSummary | null;
  reason: string | null;
  created_by: string;
  created_at: string;
  finished_at: string | null;
  age_seconds: number;
};

const TERMINAL = new Set(["published", "refused", "expired", "failed", "cancelled"]);

function errorResult(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

function nextStep(s: Pick<ReportStatus, "status" | "run_id">, isAdmin: boolean): string {
  switch (s.status) {
    case "starting":
    case "running":
      return `Check again in a few seconds with get_report_status (run_id ${s.run_id}).`;
    case "awaiting_confirmation":
      return "Confirm the report's size when your client asks (or cancel the task); it reads nothing until then.";
    case "awaiting_approval":
      return isAdmin ? `Review the report, then call approve_report with run_id ${s.run_id} to publish it.` : "Ask a company admin to review and approve it with approve_report.";
    case "published":
      return "Nothing: the report is published.";
    default:
      return "Start a new report with start_sales_report if it is still needed.";
  }
}

/** Finds the report row the caller may see (their own, or any in the company for an admin). */
function findReport(tenant: Tenant, runId: string | null): Promise<Row | null> {
  return forTenant(tenant, "read", async (db) => (await db.query<Row>(REPORT_FOR_CALLER_SQL, [tenant.orgId, runId, tenant.userId, tenant.role === "admin"])).rows[0] ?? null);
}


export function registerReportTools(
  server: McpServer,
  tenant: Tenant,
  era: "legacy" | "modern" = "modern",
  workflow: () => ReportWorkflow & TaskWorkflow = () => env.SALES_REPORTS as unknown as ReportWorkflow & TaskWorkflow,
): void {
  // Step 14: tasks/get, tasks/update and tasks/cancel for the tasks generate_sales_report starts.
  registerTaskMethods(server, tenant, era, workflow, () => ({ memberships }));

  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a sales report (as a background task)",
      description:
        "Build your company's sales report for a period: totals by month, product and customer, for `months` months ending " +
        "with December of `year` (default: the current calendar year). It runs in the background as a durable job. A client " +
        "that supports MCP Tasks gets a task to follow and is asked by the client to confirm any report over " +
        `${CONFIRM_ABOVE_MONTHS} months; other clients get a run ID to follow with get_report_status. A finished report waits for a ` +
        `company admin to publish it with approve_report. At most ${MAX_OPEN_REPORTS} unfinished reports per person.`,
      inputSchema: GenerateReportInput,
      // Adds a report, changes no existing data. Not idempotent: every call starts a new run.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } },
    },
    async (args, ctx) => {
      const limited = await writeLimitError(tenant);
      if (limited !== null) return limited;
      const year = args.year ?? new Date().getUTCFullYear();
      const months = args.months ?? 12;
      const asTask = canUseTasks(era, ctx);
      if (!asTask && months > CONFIRM_ABOVE_MONTHS && args.confirm_large_report !== true) {
        // The plain two-call fallback: nothing starts until the user has confirmed in the chat.
        const text =
          `Not started yet: a ${months}-month report (${firstMonth(year, months)} to ${year}-12) covers more than a year of orders. ` +
          "Ask the user to confirm the size. If they agree, call generate_sales_report again with the same year and months and confirm_large_report: true.";
        return { content: [{ type: "text", text }], structuredContent: { status: "confirmation_needed", year, months } };
      }
      let started;
      try {
        started = await startReport(tenant, year, workflow(), { months, asTask });
      } catch (error) {
        if (error instanceof TooManyOpenReports) {
          return errorResult(`No report was started: you already have ${MAX_OPEN_REPORTS} unfinished reports. Check them with get_report_status, or wait for them to finish or expire.`);
        }
        return databaseUnavailable(error);
      }
      if (started.status === "failed") {
        return { content: [{ type: "text", text: `Report ${started.run_id} could not be started. ${NOT_STARTED_REASON}` }], structuredContent: started, isError: true };
      }
      if (asTask) {
        try {
          // The task as stored: the row is committed and the instance created before this reply.
          const view = await getTask(tenant, started.run_id, workflow());
          // A CreateTaskResult. The SDK's tool callback type knows only CallToolResult, but it
          // passes the task result through (checked in the B1b spike and the tests).
          return createTaskResult(view) as unknown as CallToolResult;
        } catch {
          // Started, but the task could not be read back just now: point to the fallback.
          return {
            content: [{ type: "text", text: `Report ${started.run_id} started. Follow it with get_report_status (run_id ${started.run_id}).` }],
            structuredContent: started,
          };
        }
      }
      return {
        content: [
          {
            type: "text",
            text: `Report ${started.run_id} (${months} months ending ${year}-12) started in the background. Call get_report_status with run_id ${started.run_id} to follow it; it usually takes a few seconds.`,
          },
        ],
        structuredContent: started,
      };
    },
  );

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report (in the background)",
      description:
        "Start building your company's sales report for one calendar year: totals by month, product and customer. " +
        "It runs in the background as a durable job and answers at once with a run ID; it does not wait for the report. " +
        "Then call get_report_status with that run ID until the report is ready. A ready report waits for a company admin " +
        `to approve it with approve_report before it is published. At most ${MAX_OPEN_REPORTS} unfinished reports per person.`,
      inputSchema: StartReportInput,
      outputSchema: StartReportOutput,
      // Adds a report, changes no existing data. Not idempotent: every call starts a new run.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      const limited = await writeLimitError(tenant);
      if (limited !== null) return limited;
      const year = args.year ?? new Date().getUTCFullYear();
      let started;
      try {
        started = await startReport(tenant, year, workflow());
      } catch (error) {
        if (error instanceof TooManyOpenReports) {
          return errorResult(`No report was started: you already have ${MAX_OPEN_REPORTS} unfinished reports. Check them with get_report_status, or wait for them to finish or expire.`);
        }
        return databaseUnavailable(error);
      }
      if (started.status === "failed") return { content: [{ type: "text", text: `Report ${started.run_id} could not be started. ${NOT_STARTED_REASON}` }], structuredContent: started, isError: true };
      return {
        content: [{ type: "text", text: `Report ${started.run_id} for ${year} started in the background. Call get_report_status with run_id ${started.run_id} to follow it; it usually takes a few seconds.` }],
        structuredContent: started,
      };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Show where a sales report run is: its current step, any error with what to do next, and, once it is ready, the report " +
        "itself (totals, every month, top products and customers). Shows your own reports; a company admin can also see " +
        "colleagues' reports to approve them. Leave run_id out for your most recent report.",
      inputSchema: ReportStatusInput,
      outputSchema: ReportStatusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      // Step 16: one slot from the user's 120-per-minute read limit first.
      const readLimited = await readLimitError(tenant);
      if (readLimited !== null) return readLimited;
      let row: Row | null;
      try {
        row = await findReport(tenant, args.run_id ?? null);
      } catch (error) {
        return databaseUnavailable(error);
      }
      if (row === null) {
        // The same answer for an ID that never existed, another company's and (for a member) a colleague's.
        return errorResult(args.run_id === undefined ? "You have not started any sales report yet. start_sales_report starts one." : `No report ${args.run_id} that you can see was found. start_sales_report starts one.`);
      }
      let status = row.status;
      let stage = row.stage;
      let reason = row.reason;
      let workflowStatus: string | null = null;
      if (!TERMINAL.has(row.status)) {
        // Only now, with the row found in the caller's company, is the instance looked up.
        try {
          workflowStatus = (await (await workflow().get(row.run_id)).status()).status;
        } catch {
          workflowStatus = null; // not created (yet), or the Workflow API did not answer
        }
        if (workflowStatus === "errored" || workflowStatus === "terminated") {
          status = "failed";
          reason = `Failed during "${row.stage}": a step kept failing after several tries. Start a new report with start_sales_report.`;
        } else if (row.status === "starting" && row.age_seconds > STALE_START_SECONDS) {
          status = "failed";
          stage = "not started";
          reason = NOT_STARTED_REASON;
        }
      }
      const isAdmin = tenant.role === "admin";
      const result: ReportStatus = {
        run_id: row.run_id,
        year: row.year,
        months: row.months,
        status,
        stage,
        finished: TERMINAL.has(status),
        started_by_you: row.created_by === tenant.userId,
        workflow_status: workflowStatus,
        reason,
        summary: status === "awaiting_approval" || status === "published" ? row.summary : null,
        created_at: row.created_at,
        finished_at: row.finished_at,
        next_step: "",
      };
      result.next_step = nextStep(result, isAdmin);
      const text = [
        `Report ${result.run_id} (${result.year}) is ${result.status.replace("_", " ")}: ${result.stage}.`,
        result.reason ?? "",
        ...(result.summary ? summaryLines(result.summary) : []),
        `Next: ${result.next_step}`,
      ].filter((l) => l !== "");
      return { content: [{ type: "text", text: text.join("\n") }], structuredContent: result };
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report for publishing",
      description:
        "Approve a ready sales report (status awaiting_approval) in your company so its run publishes it. Company admins only. " +
        "Check the report with get_report_status first. The user confirms the approval in a confirmation form or, in a client that can't show one, on this server's browser approval page (then call again with the same arguments and the returned confirmation token). Never approve on the user's behalf, before it is sent. The run re-checks, " +
        "right before publishing, that you are still an admin and that the person who started it is still a member; " +
        "if not, the report is refused instead. Call get_report_status afterwards to see the result.",
      inputSchema: ApproveReportInput,
      outputSchema: ApproveReportOutput,
      // Step 16: destructiveHint true: publishing can't be taken back. A second approval has no effect.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const limited = await writeLimitError(tenant);
      if (limited !== null) return limited;
      if (tenant.role !== "admin") {
        return errorResult("403 Forbidden: only company admins can approve reports. Your role in this company is member. Ask an admin.");
      }
      let row: Row | null;
      try {
        row = await findReport(tenant, args.run_id);
      } catch (error) {
        return databaseUnavailable(error);
      }
      if (row === null) return errorResult(`No report ${args.run_id} was found in your company. Nothing was approved.`);
      if (row.status !== "awaiting_approval") {
        const why =
          row.status === "starting" || row.status === "running"
            ? "it is not ready yet. Check it with get_report_status and approve it once it is waiting for approval"
            : row.status === "published"
              ? "it is already published"
              : `it is ${row.status} and can no longer be approved. Start a new report with start_sales_report`;
        return errorResult(`Report ${row.run_id} was not approved: ${why}.`);
      }
      // Step 16: confirm, bound to this company, admin and run, before the approval event is sent.
      const confirmed = await confirmOrAsk({
        tenant,
        tool: "approve_report",
        args,
        ctx,
        era,
        summary: `Approve sales report ${row.run_id} (${row.months} months ending ${row.year}-12) for publishing to your company. Publishing can't be undone.`,
        confirmWord: "PUBLISH",
        // The role and the report's status above are read again on the second call, before this.
        browserApproval: true,
        unchanged: { run_id: row.run_id, approval_sent: false },
      });
      if (!confirmed.approved) return confirmed.result;
      try {
        const instance = await workflow().get(row.run_id);
        await instance.sendEvent({ type: APPROVAL_EVENT, payload: { approverId: tenant.userId, requestId: tenant.requestId } });
      } catch (error) {
        console.error("report approval could not be sent", { tenant: tenantKey(tenant, "report", row.run_id), requestId: tenant.requestId, code: safeCode(error) });
        return errorResult(`The approval for report ${row.run_id} could not be sent just now. Nothing was published. Try approve_report again in a moment.`);
      }
      return {
        content: [{ type: "text", text: `Approval sent for report ${row.run_id}. Its run now re-checks permissions and publishes it. Call get_report_status with run_id ${row.run_id} to see the result.` }],
        structuredContent: { run_id: row.run_id, approval_sent: true },
      };
    },
  );
}
