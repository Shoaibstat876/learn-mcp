import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import type { MembershipLookup } from "../auth/config";
import { CANCEL_TASK_SQL, LOCK_TASK_SQL, RECORD_ANSWER_SQL, TASK_FOR_OWNER_SQL } from "../db/reports";
import { forTenant } from "../db/tenant-db";
import { takeReadSlotOrThrow } from "../state/rate-limit";
import { tenantKey, type Tenant } from "../tenant";
import { summaryLines } from "./summary";
import { readConfirmation, TaskIdSchema, TASKS_EXTENSION, taskView, type TaskRow, type TaskView } from "./task-view";
import { CANCELLED_REASON, CONFIRM_EVENT, DECLINED_REASON, STARTER_REMOVED_REASON, type Confirmation } from "./workflow";
import { safeCode } from "../security/safe-log";

// Step 14: the server side of the MCP Tasks extension (io.modelcontextprotocol/tasks, 2026-07-28)
// for sales reports. A task IS a report row plus the Workflow instance with the same ID.
//
//   tasks/get     the task, read from the row (and, while it is being built, the instance's status)
//   tasks/update  the user's answer to the size confirmation, re-checked and sent to the run once
//   tasks/cancel  marks the row cancelled, then terminates the instance; a second cancel does nothing
//
// Authorization, in this order, on every call:
//   1. the request is 2026-07-28 ("modern") and declares the Tasks extension, or it is refused
//      with -32021 (the client could not use the answer anyway);
//   2. the task is found only as its owner sees it: in the caller's company (from the verified
//      token, under row-level security) AND started by the caller AND still within its ttl.
//      Anything else, a malformed ID, another company's task, a colleague's, an expired or unknown
//      one, gets the SAME -32602 "Task not found", so a guessed ID reveals nothing. A company admin
//      does not see colleagues' tasks here; get_report_status and approve_report are for that.
//   3. tasks/update re-reads the caller's membership after locking the row, right before it acts
//      on the answer (the request's own check ran a moment earlier), and the run checks again.

/** What the task calls need from the Workflow binding (the tests pass their own to count events). */
export interface TaskWorkflow {
  get(id: string): Promise<{
    status(): Promise<{ status: string }>;
    sendEvent(event: { type: string; payload: Confirmation }): Promise<void>;
    terminate(): Promise<void>;
  }>;
}

export interface TaskDeps {
  memberships: MembershipLookup;
}

/** The uniform refusal: unknown, malformed, expired, another company's or another user's task. */
export function taskNotFound(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");
}

/** True when this request's _meta envelope declares the Tasks extension. */
export function declaresTasks(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  const declared = capabilities?.extensions?.[TASKS_EXTENSION];
  return typeof declared === "object" && declared !== null;
}

/**
 * A task handle only for a modern request that declares Tasks. The SDK also accepts a 2025-era
 * ("legacy") request whose _meta happens to carry the capability, so the era is checked too.
 */
export function canUseTasks(era: "legacy" | "modern", ctx: ServerContext): boolean {
  return era === "modern" && declaresTasks(ctx);
}

function requireTasks(era: "legacy" | "modern", ctx: ServerContext): void {
  if (!canUseTasks(era, ctx)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
}

const TaskParams = z.object({ taskId: z.string().max(100) }).passthrough();

function parseTaskId(taskId: string): string {
  if (!TaskIdSchema.safeParse(taskId).success) throw taskNotFound();
  return taskId;
}

/** Errors other than the uniform refusal say nothing about the database (as databaseUnavailable does). */
function internal(error: unknown, tenant: Tenant, what: string): never {
  if (error instanceof ProtocolError) throw error;
  console.error(`task ${what} failed`, { tenant: tenantKey(tenant, "tasks"), requestId: tenant.requestId, code: safeCode(error) });
  throw new ProtocolError(ProtocolErrorCode.InternalError, "The task could not be read just now. Try again in a moment.");
}

/** A run in one of these states has stopped for good, so there is nothing left to terminate. */
const FINISHED_RUN = new Set(["complete", "errored", "terminated"]);

/** The run's status, or null when it cannot be read (not created, or the Workflows API failed). */
async function runStatus(instance: Awaited<ReturnType<TaskWorkflow["get"]>>): Promise<string | null> {
  try {
    return (await instance.status()).status;
  } catch {
    return null;
  }
}

/**
 * Best effort: the row is already cancelled, so a run that is not stopped still writes nothing.
 * Returns true once the run is stopped, whether by this call or before it. A repeated cancel of a
 * run that already ended is checked first rather than sent to terminate(), which refuses a
 * finished instance and would make every harmless retry look like a failure in the logs.
 */
async function terminateRun(workflow: TaskWorkflow, tenant: Tenant, taskId: string): Promise<boolean> {
  let instance: Awaited<ReturnType<TaskWorkflow["get"]>>;
  try {
    instance = await workflow.get(taskId);
  } catch (error) {
    console.log("task run not terminated", { tenant: tenantKey(tenant, "report", taskId), requestId: tenant.requestId, code: safeCode(error) });
    return false;
  }
  const before = await runStatus(instance);
  if (before !== null && FINISHED_RUN.has(before)) return true;
  try {
    await instance.terminate();
    return true;
  } catch (error) {
    // The run may have ended on its own between the status check and terminate().
    const after = await runStatus(instance);
    if (after !== null && FINISHED_RUN.has(after)) return true;
    console.log("task run not terminated", { tenant: tenantKey(tenant, "report", taskId), requestId: tenant.requestId, code: safeCode(error) });
    return false;
  }
}

/** tasks/get: the caller's own task, or the uniform refusal. */
export async function getTask(tenant: Tenant, rawTaskId: string, workflow: TaskWorkflow): Promise<TaskView> {
  const taskId = parseTaskId(rawTaskId);
  let row: TaskRow | undefined;
  try {
    row = (await forTenant(tenant, "read", (db) => db.query<TaskRow>(TASK_FOR_OWNER_SQL, [tenant.orgId, taskId, tenant.userId]))).rows[0];
  } catch (error) {
    internal(error, tenant, "get");
  }
  if (row === undefined) throw taskNotFound();
  let workflowStatus: string | null = null;
  if (row.status === "starting" || row.status === "running") {
    // Only now, with the row found as the caller's own, is the instance looked up.
    try {
      workflowStatus = (await (await workflow.get(taskId)).status()).status;
    } catch {
      workflowStatus = null; // not created (yet), or the Workflow API did not answer
    }
  }
  return taskView(row, workflowStatus, summaryLines);
}

export type UpdateOutcome = "accepted" | "declined" | "removed" | "ignored";

/**
 * tasks/update: the answer to the size confirmation. Under the row lock: only a task still waiting
 * for an unanswered question takes an answer, so a duplicate or late update is ignored (and sends
 * nothing). The caller's membership is re-read right before acting. An accept is recorded and sent
 * to the run inside the same transaction: if sending fails, nothing is recorded and the client can
 * send it again. A decline, or a caller who is no longer a member, cancels the task.
 */
export async function updateTask(
  tenant: Tenant,
  rawTaskId: string,
  inputResponses: Record<string, unknown> | undefined,
  workflow: TaskWorkflow,
  deps: TaskDeps,
): Promise<UpdateOutcome> {
  const taskId = parseTaskId(rawTaskId);
  let outcome: UpdateOutcome;
  try {
    outcome = await forTenant(tenant, "write", async (db) => {
      const row = (await db.query<TaskRow>(LOCK_TASK_SQL, [tenant.orgId, taskId, tenant.userId])).rows[0];
      if (row === undefined) throw taskNotFound();
      if (row.status !== "awaiting_confirmation" || row.confirm_state !== "pending" || row.input_key === null) return "ignored";
      const decision = readConfirmation(inputResponses?.[row.input_key]);
      if (decision === null) return "ignored"; // no answer under the key this task asked
      if ((await deps.memberships.roleIn(tenant.userId, tenant.orgId)) === null) {
        console.log("task cancelled at update: starter no longer a member", { tenant: tenantKey(tenant, "report", taskId), requestId: tenant.requestId });
        await db.query(CANCEL_TASK_SQL, [tenant.orgId, taskId, STARTER_REMOVED_REASON, null]);
        return "removed";
      }
      if (decision === "decline") {
        await db.query(CANCEL_TASK_SQL, [tenant.orgId, taskId, DECLINED_REASON, "declined"]);
        return "declined";
      }
      const recorded = await db.query(RECORD_ANSWER_SQL, [tenant.orgId, taskId, "accepted"]);
      if (recorded.rowCount !== 1) return "ignored";
      const payload: Confirmation = { decision: "accept", userId: tenant.userId, requestId: tenant.requestId };
      await (await workflow.get(taskId)).sendEvent({ type: CONFIRM_EVENT, payload });
      return "accepted";
    });
  } catch (error) {
    internal(error, tenant, "update");
  }
  if (outcome === "declined" || outcome === "removed") await terminateRun(workflow, tenant, taskId);
  return outcome;
}

/**
 * tasks/cancel: cooperative and idempotent. A task still being built (or waiting for its answer)
 * is marked cancelled under the row lock, then its run is terminated. A completed task is left as
 * it is, and the call still succeeds.
 *
 * The row is committed first and the run terminated after, so termination can fail on its own
 * (the Workflow API did not answer). The row being cancelled already stops the run from writing
 * anything, and a repeated cancel of a cancelled task tries the termination again, so a retry
 * finishes the job. Terminating a run that is already terminated or finished does nothing.
 */
export async function cancelTask(tenant: Tenant, rawTaskId: string, workflow: TaskWorkflow): Promise<{ cancelled: boolean; terminated: boolean }> {
  const taskId = parseTaskId(rawTaskId);
  let outcome: { cancelled: boolean; stopRun: boolean };
  try {
    outcome = await forTenant(tenant, "write", async (db) => {
      const row = (await db.query<TaskRow>(LOCK_TASK_SQL, [tenant.orgId, taskId, tenant.userId])).rows[0];
      if (row === undefined) throw taskNotFound();
      if (row.status === "cancelled") return { cancelled: false, stopRun: true }; // a retry: finish the termination
      const cancelled = (await db.query(CANCEL_TASK_SQL, [tenant.orgId, taskId, CANCELLED_REASON, null])).rowCount === 1;
      return { cancelled, stopRun: cancelled };
    });
  } catch (error) {
    internal(error, tenant, "cancel");
  }
  const terminated = outcome.stopRun ? await terminateRun(workflow, tenant, taskId) : false;
  return { cancelled: outcome.cancelled, terminated };
}

/**
 * Registers tasks/get, tasks/update and tasks/cancel on this request's server. `era` is the
 * factory's request era; `tenant` is the verified caller. Each method answers {} or the task.
 */
export function registerTaskMethods(server: McpServer, tenant: Tenant, era: "legacy" | "modern", workflow: () => TaskWorkflow, deps: () => TaskDeps): void {
  server.server.setRequestHandler("tasks/get", { params: TaskParams }, async (params, ctx) => {
    requireTasks(era, ctx);
    // Step 16: one read slot (READ_LIMIT). tasks/update and tasks/cancel are writes, not counted here.
    await takeReadSlotOrThrow(tenant);
    return { ...(await getTask(tenant, params.taskId, workflow())) };
  });
  server.server.setRequestHandler("tasks/update", { params: TaskParams }, async (params, ctx) => {
    requireTasks(era, ctx);
    // The SDK lifts inputResponses out of params into ctx.mcpReq (multi-round-trip requests).
    // Untrusted input: only the answer under this task's own key is read, and checked.
    const responses = ctx.mcpReq.inputResponses ?? (params as { inputResponses?: Record<string, unknown> }).inputResponses;
    await updateTask(tenant, params.taskId, responses, workflow(), deps());
    return {};
  });
  server.server.setRequestHandler("tasks/cancel", { params: TaskParams }, async (params, ctx) => {
    requireTasks(era, ctx);
    await cancelTask(tenant, params.taskId, workflow());
    return {};
  });
}
