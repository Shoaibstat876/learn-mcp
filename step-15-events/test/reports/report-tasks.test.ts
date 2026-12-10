import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { d1Memberships } from "../../src/auth/memberships";
import { SALES_TOTALS_SQL } from "../../src/db/orders";
import type { ReportSummary } from "../../src/reports/summary";
import { cancelTask, updateTask, type TaskWorkflow } from "../../src/reports/tasks";
import { CANCELLED_REASON, CONFIRM_EVENT, DECLINED_REASON, STARTER_REMOVED_REASON } from "../../src/reports/workflow";
import type { Tenant } from "../../src/tenant";
import { connectNewUser, registerClient, type SignedInUser } from "../auth-helpers";
import { callTool, mcpRaw, taskRequest, useToken } from "../mcp";
import { seedCompany, withOwnerRollback, withWriteClient } from "../sales-helpers";

// Step 14: sales reports as MCP tasks, end to end, against real Postgres (the step-15-test Neon
// branch, reset and migrated through 0012 before the run), the local D1 sign-in database and the
// REAL Workflow in the local Workers runtime. Requests go through the Worker's own /mcp endpoint
// with real OAuth tokens, as a 2026-07-28 client that declares the Tasks extension (taskRequest).
// None of this is live proof: it runs locally, never against the deployed Worker.
//
// The negative tests the step requires:
//   - a task ID from another company is refused by tasks/get, tasks/update and tasks/cancel, with
//     the same answer as an ID that never existed; a colleague in the same company too;
//   - cancelling a task terminates its Workflow run, and a second cancel changes nothing;
//   - a user removed while the task waits in input_required: the task is cancelled, not continued;
//   - a duplicate tasks/update sends ONE event; an expired task is refused; no token is a 401;
//   - a client without Tasks gets the fallback (a plain result), and tasks/* answer it -32021.

const YEAR = 2026;
const RUN_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT = 300_000;
const NOT_FOUND = { code: -32602, message: "Failed to retrieve task: Task not found" };
const UNKNOWN_ID = `RPT-${"0F".repeat(16)}`;
const ACCEPT = { "confirm-size-1": { action: "accept", content: { confirm: true } } };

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
const removeMember = (orgId: string, userId: string) =>
  env.DB.prepare('DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(orgId, userId).run();

function tenantOf(user: SignedInUser, role: "member" | "admin"): Tenant {
  return { userId: user.userId, orgId: user.orgId, role, tier: "shared", database: "HYPERDRIVE", requestId: crypto.randomUUID() };
}
async function newCompany(): Promise<{ user: SignedInUser; tenant: Tenant }> {
  const user = await connectNewUser(clientId);
  await seedCompany(user.orgId);
  return { user, tenant: tenantOf(user, "admin") };
}
async function newColleague(orgId: string, role: "member" | "admin"): Promise<{ user: SignedInUser; tenant: Tenant }> {
  const user = await connectNewUser(clientId, { chooseOrgId: orgId, afterSignUp: (userId) => addMember(orgId, userId, role) });
  return { user, tenant: tenantOf(user, role) };
}

type TaskResult = {
  resultType?: string;
  taskId: string;
  status: string;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs?: number;
  inputRequests?: Record<string, { method: string; params: { mode: string; message: string } }>;
  result?: { isError?: boolean; structuredContent?: { summary: ReportSummary | null; months: number; status: string } };
};

const generate = (args: Record<string, unknown>, tasks = true) => taskRequest<TaskResult & { content?: { text?: string }[]; structuredContent?: { run_id: string } }>("tools/call", { name: "generate_sales_report", arguments: args }, { tasks });
const getTask = (taskId: string, tasks = true) => taskRequest<TaskResult>("tasks/get", { taskId }, { tasks });
const updateTaskRpc = (taskId: string, inputResponses: Record<string, unknown>) => taskRequest<Record<string, never>>("tasks/update", { taskId, inputResponses });
const cancelTaskRpc = (taskId: string) => taskRequest<Record<string, never>>("tasks/cancel", { taskId });

type Row = { status: string; stage: string; reason: string | null; summary: ReportSummary | null; confirm_state: string; is_task: boolean; months: number; finished: boolean };
function rowOf(orgId: string, runId: string): Promise<Row | null> {
  return withOwnerRollback(async (c) =>
    (
      await c.query<Row>(
        "SELECT status, stage, reason, summary, confirm_state, is_task, months, finished_at IS NOT NULL AS finished FROM public.reports WHERE org_id = $1 AND run_id = $2",
        [orgId, runId],
      )
    ).rows[0] ?? null,
  );
}

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what} did not happen; last: ${JSON.stringify(value)?.slice(0, 200)}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const instanceStatus = async (id: string) => (await (await env.SALES_REPORTS.get(id)).status()).status;
const trueOrders = (orgId: string) =>
  withOwnerRollback(async (c) => (await c.query<{ orders: number }>(SALES_TOTALS_SQL, [orgId, `${YEAR}-01-01`, `${YEAR}-12-31`])).rows[0]?.orders ?? 0);

/** Starts an 18-month report as a task and waits until it asks for its confirmation. */
async function waitingTask(user: SignedInUser): Promise<string> {
  useToken(user.accessToken);
  const created = await generate({ year: YEAR, months: 18 });
  expect(created.body.result?.resultType).toBe("task");
  expect(created.body.result?.status).toBe("input_required");
  return created.body.result?.taskId as string;
}

describe("a report as an MCP task, start to finish", () => {
  it("returns a task handle at once, reports progress, and completes with the saved report", { timeout: TEST_TIMEOUT }, async () => {
    const { user } = await newCompany();
    useToken(user.accessToken);
    const created = await generate({ year: YEAR });
    const task = created.body.result;
    expect(task?.resultType).toBe("task");
    expect(task?.taskId).toMatch(/^RPT-[0-9A-F]{32}$/);
    expect(task?.status).toBe("working");
    expect(task?.ttlMs).toBe(7 * 24 * 60 * 60 * 1000);
    expect(task?.pollIntervalMs).toBeGreaterThan(0);
    expect(task?.inputRequests).toBeUndefined();
    // Durable before the reply: the row is there, marked as a task.
    expect((await rowOf(user.orgId, task?.taskId as string))?.is_task).toBe(true);

    const done = await poll(() => getTask(task?.taskId as string), (r) => r.body.result?.status === "completed", "task completion");
    const result = done.body.result?.result;
    expect(result?.isError ?? false).toBe(false);
    expect(result?.structuredContent?.status).toBe("awaiting_approval");
    expect(result?.structuredContent?.summary?.orders).toBe(await trueOrders(user.orgId));
  });

  it("a report over 12 months asks first (input_required), then runs once confirmed through tasks/update", { timeout: TEST_TIMEOUT }, async () => {
    const { user } = await newCompany();
    const taskId = await waitingTask(user);
    const asked = await getTask(taskId);
    expect(asked.body.result?.status).toBe("input_required");
    expect(Object.keys(asked.body.result?.inputRequests ?? {})).toEqual(["confirm-size-1"]);
    expect(asked.body.result?.inputRequests?.["confirm-size-1"]?.params.message).toContain("18 months");
    // Nothing was read while it waited.
    expect((await rowOf(user.orgId, taskId))?.stage).toBe("waiting for your confirmation");

    expect((await updateTaskRpc(taskId, ACCEPT)).body).toMatchObject({ result: {} });
    const done = await poll(() => getTask(taskId), (r) => r.body.result?.status === "completed", "confirmed task completion");
    expect(done.body.result?.result?.structuredContent?.months).toBe(18);
    expect(done.body.result?.result?.structuredContent?.summary?.by_month).toHaveLength(18);
  });

  it("a declined confirmation cancels the task with the reason and terminates its run", { timeout: TEST_TIMEOUT }, async () => {
    const { user } = await newCompany();
    const taskId = await waitingTask(user);
    await updateTaskRpc(taskId, { "confirm-size-1": { action: "decline" } });
    const task = (await getTask(taskId)).body.result;
    expect({ status: task?.status, message: task?.statusMessage }).toEqual({ status: "cancelled", message: DECLINED_REASON });
    await poll(() => instanceStatus(taskId), (s) => s === "terminated", "termination after decline");
    expect((await rowOf(user.orgId, taskId))?.summary).toBeNull();
  });
});

describe("duplicate updates and cancellation are safe", () => {
  it("a duplicate tasks/update is acknowledged but sends exactly one event to the run", { timeout: TEST_TIMEOUT }, async () => {
    const { user, tenant } = await newCompany();
    const taskId = await waitingTask(user);
    const sent: string[] = [];
    const real = env.SALES_REPORTS as unknown as TaskWorkflow;
    const counting: TaskWorkflow = {
      async get(id) {
        const instance = await real.get(id);
        return {
          status: () => instance.status(),
          terminate: () => instance.terminate(),
          sendEvent: async (event) => {
            sent.push(event.type);
            await instance.sendEvent(event);
          },
        };
      },
    };
    const deps = { memberships: d1Memberships(env.DB) };
    expect(await updateTask(tenant, taskId, ACCEPT, counting, deps)).toBe("accepted");
    expect(await updateTask(tenant, taskId, ACCEPT, counting, deps)).toBe("ignored");
    // ...and through the protocol, a third copy is acknowledged with {} and changes nothing.
    expect((await updateTaskRpc(taskId, ACCEPT)).body.error).toBeUndefined();
    expect(sent).toEqual([CONFIRM_EVENT]);
    await poll(() => getTask(taskId), (r) => r.body.result?.status === "completed", "completion after one confirmation");
  });

  it("tasks/cancel terminates the Workflow run; a second cancel is a no-op; a finished task cannot be cancelled", { timeout: TEST_TIMEOUT }, async () => {
    const { user, tenant } = await newCompany();
    const taskId = await waitingTask(user);
    expect((await cancelTaskRpc(taskId)).body).toMatchObject({ result: {} });
    await poll(() => instanceStatus(taskId), (s) => s === "terminated", "termination after cancel");
    const first = await rowOf(user.orgId, taskId);
    expect({ status: first?.status, reason: first?.reason, finished: first?.finished }).toEqual({ status: "cancelled", reason: CANCELLED_REASON, finished: true });
    expect((await getTask(taskId)).body.result?.status).toBe("cancelled");

    // Second cancel: acknowledged, the row does not change, and the run, already stopped, is not
    // sent to terminate() again (Cloudflare refuses a finished instance), yet it counts as stopped.
    expect((await cancelTaskRpc(taskId)).body.error).toBeUndefined();
    const terminateCalls: string[] = [];
    const real = env.SALES_REPORTS as unknown as TaskWorkflow;
    const watching: TaskWorkflow = {
      async get(id) {
        const instance = await real.get(id);
        return { status: () => instance.status(), sendEvent: (e) => instance.sendEvent(e), terminate: async () => { terminateCalls.push(id); await instance.terminate(); } };
      },
    };
    expect(await cancelTask(tenant, taskId, watching)).toEqual({ cancelled: false, terminated: true });
    expect(terminateCalls).toEqual([]);
    expect(await rowOf(user.orgId, taskId)).toEqual(first);
    expect(await instanceStatus(taskId)).toBe("terminated");

    // A completed task stays completed: its report is saved and goes on to approval.
    const created = await generate({ year: YEAR });
    const doneId = created.body.result?.taskId as string;
    await poll(() => getTask(doneId), (r) => r.body.result?.status === "completed", "completion");
    expect((await cancelTaskRpc(doneId)).body.error).toBeUndefined();
    expect((await rowOf(user.orgId, doneId))?.status).toBe("awaiting_approval");
  });
});

describe("a termination that fails after the row is cancelled", () => {
  it("leaves the task cancelled (the run writes nothing), and a retried cancel finishes the termination", { timeout: TEST_TIMEOUT }, async () => {
    const { user, tenant } = await newCompany();
    const taskId = await waitingTask(user);
    const real = env.SALES_REPORTS as unknown as TaskWorkflow;
    // The Workflow API fails at the moment of termination, after the row was committed.
    const failing: TaskWorkflow = {
      async get(id) {
        const instance = await real.get(id);
        return { status: () => instance.status(), sendEvent: (e) => instance.sendEvent(e), terminate: async () => { throw new Error("Workflows API unavailable"); } };
      },
    };
    expect(await cancelTask(tenant, taskId, failing)).toEqual({ cancelled: true, terminated: false });
    const cancelled = await rowOf(user.orgId, taskId);
    expect({ status: cancelled?.status, reason: cancelled?.reason }).toEqual({ status: "cancelled", reason: CANCELLED_REASON });
    expect(["running", "waiting"]).toContain(await instanceStatus(taskId)); // still alive: not terminated yet
    expect((await getTask(taskId)).body.result?.status).toBe("cancelled");

    // Even if the stuck run is woken, it re-reads the row and writes nothing.
    await (await env.SALES_REPORTS.get(taskId)).sendEvent({ type: CONFIRM_EVENT, payload: { decision: "accept", userId: user.userId, requestId: "late" } });
    await poll(() => instanceStatus(taskId), (s) => s === "complete", "the woken run ending without work");
    expect(await rowOf(user.orgId, taskId)).toEqual(cancelled);

    // A second task whose termination failed is stopped by a retried cancel. The run must first be
    // parked in its confirmation wait: cancelled before its first step, it ends cleanly on its own
    // (that step reads the row, sees "cancelled" and stops), which leaves nothing to terminate.
    // The local engine gives no "waiting" signal, so the test allows the first step time to finish.
    const second = await waitingTask(user);
    await new Promise((resolve) => setTimeout(resolve, 20_000));
    await cancelTask(tenant, second, failing);
    expect(["running", "waiting"]).toContain(await instanceStatus(second));
    const terminateCalls: string[] = [];
    const watching: TaskWorkflow = {
      async get(id) {
        const instance = await real.get(id);
        return { status: () => instance.status(), sendEvent: (e) => instance.sendEvent(e), terminate: async () => { terminateCalls.push(id); await instance.terminate(); } };
      },
    };
    expect(await cancelTask(tenant, second, watching)).toEqual({ cancelled: false, terminated: true });
    expect(terminateCalls).toEqual([second]);
    await poll(() => instanceStatus(second), (s) => s === "terminated", "termination on retry");
    const after = await rowOf(user.orgId, second);
    expect({ status: after?.status, reason: after?.reason, summary: after?.summary }).toEqual({ status: "cancelled", reason: CANCELLED_REASON, summary: null });
    // ...and the protocol's own retry is acknowledged too, with nothing left to change.
    expect((await cancelTaskRpc(second)).body.error).toBeUndefined();
  });
});

describe("tenant isolation and ownership", () => {
  it("another company's user gets the same 'not found' from get, update and cancel as for an unknown ID, and nothing changes", { timeout: TEST_TIMEOUT }, async () => {
    const owner = await newCompany();
    const outsider = await newCompany();
    const taskId = await waitingTask(owner.user);

    useToken(outsider.user.accessToken);
    const unknown = await getTask(UNKNOWN_ID);
    expect(unknown.body.error).toEqual(NOT_FOUND);
    expect((await getTask(taskId)).body.error).toEqual(NOT_FOUND);
    expect((await updateTaskRpc(taskId, ACCEPT)).body.error).toEqual(NOT_FOUND);
    expect((await cancelTaskRpc(taskId)).body.error).toEqual(NOT_FOUND);

    const row = await rowOf(owner.user.orgId, taskId);
    expect({ status: row?.status, confirm_state: row?.confirm_state }).toEqual({ status: "awaiting_confirmation", confirm_state: "pending" });
    expect(["running", "waiting"]).toContain(await instanceStatus(taskId));
  });

  it("a colleague in the same company, even an admin, gets the same 'not found': tasks belong to the user who started them", { timeout: TEST_TIMEOUT }, async () => {
    const owner = await newCompany();
    const member = await newColleague(owner.user.orgId, "member");
    const admin = await newColleague(owner.user.orgId, "admin");
    const taskId = await waitingTask(member.user);
    for (const other of [admin.user, owner.user]) {
      useToken(other.accessToken);
      expect((await getTask(taskId)).body.error).toEqual(NOT_FOUND);
      expect((await updateTaskRpc(taskId, ACCEPT)).body.error).toEqual(NOT_FOUND);
      expect((await cancelTaskRpc(taskId)).body.error).toEqual(NOT_FOUND);
    }
    expect((await rowOf(owner.user.orgId, taskId))?.status).toBe("awaiting_confirmation");
  });

  it("an expired task is refused like an unknown one", { timeout: TEST_TIMEOUT }, async () => {
    const { user } = await newCompany();
    const taskId = await waitingTask(user);
    await withWriteClient((c) => c.query("UPDATE public.reports SET task_expires_at = created_at + interval '1 millisecond' WHERE org_id = $1 AND run_id = $2", [user.orgId, taskId]));
    expect((await getTask(taskId)).body.error).toEqual(NOT_FOUND);
    expect((await cancelTaskRpc(taskId)).body.error).toEqual(NOT_FOUND);
  });

  it("with no token, tasks/get is a 401", async () => {
    useToken(null);
    expect((await mcpRaw("tasks/get", { taskId: UNKNOWN_ID })).status).toBe(401);
  });
});

describe("authority at run time: a user removed while the task waits in input_required", () => {
  it("their task is cancelled with the reason, and no report is read or saved", { timeout: TEST_TIMEOUT }, async () => {
    const owner = await newCompany();
    const starter = await newColleague(owner.user.orgId, "member");
    const taskId = await waitingTask(starter.user);
    await removeMember(owner.user.orgId, starter.user.userId);

    // The removed user can no longer reach the task at all: their token resolves to no tenant.
    useToken(starter.user.accessToken);
    expect((await updateTaskRpc(taskId, ACCEPT)).status).not.toBe(200);

    // An answer already on its way (sent just before the removal, as tasks/update would) reaches
    // the run, which re-checks the starter's membership after the row lock and cancels instead.
    const instance = await env.SALES_REPORTS.get(taskId);
    await instance.sendEvent({ type: CONFIRM_EVENT, payload: { decision: "accept", userId: starter.user.userId, requestId: "raced-update" } });
    const row = await poll(() => rowOf(owner.user.orgId, taskId), (r) => r?.finished === true, "cancellation of the removed user's task");
    expect({ status: row?.status, reason: row?.reason, summary: row?.summary, stage: row?.stage }).toEqual({ status: "cancelled", reason: STARTER_REMOVED_REASON, summary: null, stage: "cancelled" });
  });

  it("tasks/update itself re-checks membership after the row lock and cancels instead of sending the answer", { timeout: TEST_TIMEOUT }, async () => {
    const owner = await newCompany();
    const starter = await newColleague(owner.user.orgId, "member");
    const taskId = await waitingTask(starter.user);
    const sent: string[] = [];
    const real = env.SALES_REPORTS as unknown as TaskWorkflow;
    const watching: TaskWorkflow = {
      async get(id) {
        const instance = await real.get(id);
        return { status: () => instance.status(), terminate: () => instance.terminate(), sendEvent: async (e) => { sent.push(e.type); await instance.sendEvent(e); } };
      },
    };
    // Removed between the request's own check and the row lock: the lookup now says "no role".
    const removedMeanwhile = { memberships: { roleIn: async () => null } };
    expect(await updateTask(starter.tenant, taskId, ACCEPT, watching, removedMeanwhile)).toBe("removed");
    expect(sent).toEqual([]);
    const row = await rowOf(owner.user.orgId, taskId);
    expect({ status: row?.status, reason: row?.reason }).toEqual({ status: "cancelled", reason: STARTER_REMOVED_REASON });
    await poll(() => instanceStatus(taskId), (s) => s === "terminated", "termination after removal");
  });
});

describe("the fallback for clients without Tasks", () => {
  it("generate_sales_report answers with a run ID that get_report_status follows, and tasks/* are refused with -32021", { timeout: TEST_TIMEOUT }, async () => {
    const { user } = await newCompany();
    useToken(user.accessToken);
    const started = await generate({ year: YEAR }, false);
    expect(started.body.result?.resultType).not.toBe("task");
    const runId = started.body.result?.structuredContent?.run_id as string;
    expect(runId).toMatch(/^RPT-[0-9A-F]{32}$/);
    await poll(() => callTool("get_report_status", { run_id: runId }), (r) => (r.body.result?.structuredContent as { status?: string } | undefined)?.status === "awaiting_approval", "fallback report");
    expect((await getTask(runId, false)).body.error?.code).toBe(-32021);
    // Started without Tasks, it is not a task even for a client that has them.
    expect((await getTask(runId, true)).body.error).toEqual(NOT_FOUND);
    expect((await rowOf(user.orgId, runId))?.is_task).toBe(false);
  });

  it("a long report without Tasks starts only on the second call, after the user confirmed", { timeout: TEST_TIMEOUT }, async () => {
    const { user } = await newCompany();
    useToken(user.accessToken);
    const first = await generate({ year: YEAR, months: 18 }, false);
    expect(first.body.result?.structuredContent).toEqual({ status: "confirmation_needed", year: YEAR, months: 18 });
    const second = await generate({ year: YEAR, months: 18, confirm_large_report: true }, false);
    const runId = second.body.result?.structuredContent?.run_id as string;
    const row = await poll(() => rowOf(user.orgId, runId), (r) => r?.status === "awaiting_approval", "confirmed fallback report");
    expect({ months: row?.months, confirm_state: row?.confirm_state }).toEqual({ months: 18, confirm_state: "accepted" });
  });
});
