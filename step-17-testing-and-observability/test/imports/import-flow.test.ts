import { createExecutionContext, createMessageBatch, getQueueResult, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import worker from "../../src/index";
import { DEAD_LETTER_REASON, ROLE_DEMOTED_REASON, ROLE_GONE_REASON, handleImportMessage } from "../../src/imports/consumer";
import { CSV_HEADER, parseImportCsv } from "../../src/imports/csv";
import { IMPORT_DLQ, IMPORT_QUEUE, type ImportMessage } from "../../src/imports/messages";
import { NOT_QUEUED_REASON, startImport, type ImportSender, type ImportWatcher, type StartedImport } from "../../src/imports/producer";
import { RECONCILE_REASON, reconcileImport } from "../../src/imports/reconcile";
import { d1Memberships } from "../../src/auth/memberships";
import { neonPlacements } from "../../src/db/tenant-db";
import { userStateFor, type UserState } from "../../src/state/user-state";
import type { Tenant } from "../../src/tenant";
import { connectNewUser, registerClient, type SignedInUser } from "../auth-helpers";
import { callTool, confirmTool, useToken } from "../mcp";
// Step 16: approving, replacing, overwriting, importing and removing now need the typed word (confirmTool).
import { seedCompany, seedDedicatedCompany, withOwnerRollback, withWriteClient, type TestDatabase } from "../sales-helpers";

// Step 12: background order imports end to end, against real Postgres (the step-17-test Neon
// branch, reset and migrated before the run) and the local D1 sign-in database.
//
// Most tests drive the two halves directly, so each step is deterministic:
//   producer  startImport(...) with a sender that CAPTURES the messages instead of queueing them;
//   consumer  the Worker's own queue() handler, given those messages as a batch (createMessageBatch),
//             in any order, any number of times, from the main queue or the dead-letter queue.
// One test goes through /mcp and the real local queue instead, and waits for the consumer.

const TODAY = new Date().toISOString().slice(0, 10);
const HEADER = CSV_HEADER.join(",");

let clientId: string;
afterEach(() => useToken(undefined));
beforeAll(async () => {
  clientId = await registerClient();
});

/** A new user who is admin of their own new company, with the demo customers and products. */
async function newCompany(database: TestDatabase = "shared"): Promise<{ user: SignedInUser; tenant: Tenant }> {
  const user = await connectNewUser(clientId);
  if (database === "shared") await seedCompany(user.orgId);
  else await seedDedicatedCompany(user.orgId);
  const tenant: Tenant = {
    userId: user.userId,
    orgId: user.orgId,
    role: "admin",
    tier: database === "shared" ? "shared" : "dedicated",
    database: database === "shared" ? "HYPERDRIVE" : "HYPERDRIVE_ENTERPRISE",
    requestId: crypto.randomUUID(),
  };
  return { user, tenant };
}

async function addMember(orgId: string, userId: string, role: "member" | "admin"): Promise<void> {
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

/** A sender that keeps the messages for the test to deliver, optionally failing after `okCount`. */
function capture(okCount = Number.POSITIVE_INFINITY): ImportSender & { sent: ImportMessage[] } {
  const sent: ImportMessage[] = [];
  return {
    sent,
    async sendBatch(messages) {
      for (const message of messages) {
        if (sent.length >= okCount) throw new Error("queue unavailable");
        sent.push(message.body);
      }
    },
  };
}

/** Most tests reconcile by hand, so the watcher only records; one test uses the real UserState. */
const noWatch: ImportWatcher = { watchImport: async () => true };

async function start(tenant: Tenant, lines: string[], sender = capture(), watcher = noWatch): Promise<{ started: StartedImport; sent: ImportMessage[] }> {
  const parsed = parseImportCsv([HEADER, ...lines].join("\n"), TODAY);
  if (!parsed.ok) throw new Error(parsed.error);
  const started = await startImport(tenant, parsed, sender, watcher);
  return { started, sent: sender.sent };
}

let messageCounter = 0;
/** Delivers messages to the Worker's queue() handler as one batch, as Cloudflare would. */
async function deliver(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => {
      messageCounter += 1;
      return { id: `m-${messageCounter}`, timestamp: new Date(), body, attempts };
    }),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, env, ctx);
  const result = await getQueueResult(batch, ctx);
  return { ids: batch.messages.map((m) => m.id), acked: result.explicitAcks, retried: result.retryMessages };
}

type ImportState = { status: string; reason: string | null; total_rows: number; done: number; failed: number; finished: boolean };

/** The import's state and its rows, read as the owner (no row-level security) to see the truth. */
async function stateOf(orgId: string, importId: string, database: TestDatabase = "shared"): Promise<ImportState> {
  return withOwnerRollback(async (c) => {
    const row = (
      await c.query<ImportState>(
        `SELECT i.status, i.reason, i.total_rows, i.finished_at IS NOT NULL AS finished,
                (SELECT count(*) FROM public.import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.status = 'done')::int AS done,
                (SELECT count(*) FROM public.import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.status = 'failed')::int AS failed
         FROM public.imports i WHERE i.org_id = $1 AND i.import_id = $2`,
        [orgId, importId],
      )
    ).rows[0];
    if (row === undefined) throw new Error("no such import");
    return row;
  }, database);
}

/** A committed change as the owner, for simulating states the code can't reach on its own. */
async function withOwnerCommit(orgId: string, sql: string, params: unknown[]): Promise<void> {
  await withWriteClient((c) => c.query(sql, [orgId, ...params]));
}

const ordersLike = (orgId: string, pattern: string, database: TestDatabase = "shared") =>
  withOwnerRollback(async (c) => Number((await c.query<{ n: string }>("SELECT count(*) AS n FROM public.orders WHERE org_id = $1 AND order_ref LIKE $2", [orgId, pattern])).rows[0]?.n), database);

const reasonsOf = (orgId: string, importId: string) =>
  withOwnerRollback(async (c) =>
    (await c.query<{ row_number: number; reason: string }>("SELECT row_number, reason FROM public.import_rows WHERE org_id = $1 AND import_id = $2 AND status = 'failed' ORDER BY row_number", [orgId, importId])).rows,
  );

/** n good rows with no order_ref, so each gets IMP-<id>-<row>. */
const goodRows = (n: number) => Array.from({ length: n }, () => `,2026-11-01,Harbor Mart,Black Tea 1kg,1`);

describe("a background import, start to finish", () => {
  it("records good rows, reports bad ones with reasons, and finishes with every row counted", async () => {
    const { tenant } = await newCompany();
    const { started, sent } = await start(tenant, [
      "IMPT-1,2026-11-01,Harbor Mart,Black Tea 1kg,3",
      "IMPT-2,2026-11-02,Harbor Mart,Matcha Powder 100g,1",
      "IMPT-3,2026-11-03,Harbor Mart,Unicorn Milk,1", // unknown product: fails in the consumer
      "IMPT-4,2026-11-04,Nobody At All Ltd,Black Tea 1kg,1", // unknown customer: fails in the consumer
      "IMPT-5,2999-01-01,Harbor Mart,Black Tea 1kg,1", // future date: fails at once
      ",2026-11-05,Harbor Mart,Black Tea 1kg,2",
    ]);
    expect(started).toMatchObject({ status: "queued", total_rows: 6, queued_rows: 5, rejected_rows: 1, batches: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.envelope).toEqual({ orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId });
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "queued", done: 0, failed: 1, finished: false });

    const { ids, acked, retried } = await deliver(IMPORT_QUEUE, sent);
    expect(acked).toEqual(ids);
    expect(retried).toEqual([]);
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "done", total_rows: 6, done: 3, failed: 3, finished: true });
    expect(await ordersLike(tenant.orgId, "IMPT-%")).toBe(2);
    expect(await ordersLike(tenant.orgId, `${started.import_id}-%`)).toBe(1);
    const reasons = await reasonsOf(tenant.orgId, started.import_id);
    expect(reasons.map((r) => r.row_number)).toEqual([3, 4, 5]);
    expect(reasons[0]?.reason).toContain("No product named");
    expect(reasons[1]?.reason).toContain("No customer named");
    expect(reasons[2]?.reason).toContain("future");
  });

  it("finishes at once when no row passes the checks, with nothing queued", async () => {
    const { tenant } = await newCompany();
    const { started, sent } = await start(tenant, ["BAD-1,2999-01-01,Harbor Mart,Black Tea 1kg,1"]);
    expect(started).toMatchObject({ status: "done", queued_rows: 0, rejected_rows: 1, batches: 0 });
    expect(sent).toEqual([]);
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "done", done: 0, failed: 1, finished: true });
  });

  it("splits rows into messages of 50 and finishes only when the last one is in, in any order", async () => {
    const { tenant } = await newCompany();
    const { started, sent } = await start(tenant, goodRows(120));
    expect(sent.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    await deliver(IMPORT_QUEUE, [sent[2], sent[0]]);
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "queued", done: 70, finished: false });
    await deliver(IMPORT_QUEUE, [sent[1]]);
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "done", done: 120, failed: 0, finished: true });
    // 120 rows are about 840 round trips to Neon (7 per row). Measured from this machine: about 266 ms
    // each, so about 4 minutes. A broken assertion still fails at once.
  }, 600_000);
});

describe("at-least-once delivery: a repeated message changes nothing", () => {
  it("the same batch delivered twice, and inside one batch, records each order once", async () => {
    const { tenant } = await newCompany();
    const { started, sent } = await start(tenant, goodRows(3));
    await deliver(IMPORT_QUEUE, sent);
    const before = await ordersLike(tenant.orgId, `${started.import_id}-%`);
    const again = await deliver(IMPORT_QUEUE, [sent[0], sent[0]], 2);
    expect(again.acked).toEqual(again.ids);
    expect(await ordersLike(tenant.orgId, `${started.import_id}-%`)).toBe(before);
    expect(before).toBe(3);
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "done", done: 3, failed: 0 });
  });

  it("importing the same file again with its own order_refs records nothing twice: those rows fail as already existing", async () => {
    const { tenant } = await newCompany();
    const lines = ["DUP-1,2026-11-01,Harbor Mart,Black Tea 1kg,1", "DUP-2,2026-11-02,Harbor Mart,Black Tea 1kg,1"];
    const first = await start(tenant, lines);
    await deliver(IMPORT_QUEUE, first.sent);
    const second = await start(tenant, lines);
    await deliver(IMPORT_QUEUE, second.sent);
    expect(await ordersLike(tenant.orgId, "DUP-%")).toBe(2);
    expect(await stateOf(tenant.orgId, second.started.import_id)).toMatchObject({ status: "done", done: 0, failed: 2 });
    expect((await reasonsOf(tenant.orgId, second.started.import_id))[0]?.reason).toContain("already exists");
  });
});

describe("tenant isolation: the envelope decides, and must match the import", () => {
  it("a message naming another company, or another user, writes nothing and is set aside", async () => {
    const victim = await newCompany();
    const attacker = await newCompany();
    const { started, sent } = await start(victim.tenant, goodRows(2));
    const message = sent[0] as ImportMessage;
    // The attacker's company with the victim's import ID: not found under row-level security.
    const asAttackerCompany = { ...message, envelope: { ...message.envelope, orgId: attacker.tenant.orgId, userId: attacker.tenant.userId } };
    // The victim's company but the attacker's user: the import was not started by them.
    const asAttackerUser = { ...message, envelope: { ...message.envelope, userId: attacker.tenant.userId } };
    const { ids, acked } = await deliver(IMPORT_QUEUE, [asAttackerCompany, asAttackerUser]);
    expect(acked).toEqual(ids);
    expect(await stateOf(victim.tenant.orgId, started.import_id)).toMatchObject({ status: "queued", done: 0, failed: 0 });
    expect(await ordersLike(victim.tenant.orgId, `${started.import_id}-%`)).toBe(0);
    expect(await ordersLike(attacker.tenant.orgId, `${started.import_id}-%`)).toBe(0);
    // The real message still works afterwards.
    await deliver(IMPORT_QUEUE, [message]);
    expect(await stateOf(victim.tenant.orgId, started.import_id)).toMatchObject({ status: "done", done: 2 });
  });

  it("a dedicated company's import is written only in its own database", async () => {
    const { tenant } = await newCompany("enterprise");
    const { started, sent } = await start(tenant, goodRows(2));
    await deliver(IMPORT_QUEUE, sent);
    expect(await stateOf(tenant.orgId, started.import_id, "enterprise")).toMatchObject({ status: "done", done: 2 });
    expect(await ordersLike(tenant.orgId, `${started.import_id}-%`, "enterprise")).toBe(2);
    expect(await ordersLike(tenant.orgId, `${started.import_id}-%`, "shared")).toBe(0);
    await expect(stateOf(tenant.orgId, started.import_id, "shared")).rejects.toThrow("no such import");
  });

  it("get_import_status shows only the caller's own imports: another company, or another user, finds nothing", async () => {
    const owner = await newCompany();
    const { started } = await start(owner.tenant, goodRows(1));
    const outsider = await newCompany();
    const colleague = await connectNewUser(clientId, { chooseOrgId: owner.user.orgId, afterSignUp: (userId) => addMember(owner.user.orgId, userId, "admin") });
    for (const user of [outsider.user, colleague]) {
      useToken(user.accessToken);
      const result = (await callTool("get_import_status", { import_id: started.import_id })).body.result;
      expect(result?.isError).toBe(true);
      expect(result?.content[0]?.text).toContain(`No import ${started.import_id} of yours was found`);
    }
  });
});

describe("authority at run time: the consumer re-checks the user before every batch", () => {
  it("a user removed from the company mid-import: the remaining batches are refused, not written", async () => {
    const { tenant } = await newCompany();
    const { started, sent } = await start(tenant, goodRows(120));
    await deliver(IMPORT_QUEUE, [sent[0]]);
    expect(await ordersLike(tenant.orgId, `${started.import_id}-%`)).toBe(50);

    await env.DB.prepare('DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(tenant.orgId, tenant.userId).run();
    const after = await deliver(IMPORT_QUEUE, [sent[1], sent[2]]);
    expect(after.acked).toEqual(after.ids);
    expect(await ordersLike(tenant.orgId, `${started.import_id}-%`)).toBe(50);
    const state = await stateOf(tenant.orgId, started.import_id);
    expect(state).toMatchObject({ status: "refused", reason: ROLE_GONE_REASON, done: 50, failed: 70, finished: true });
    // Every row is accounted for, and the first refused row says why.
    expect(state.done + state.failed).toBe(state.total_rows);
    expect((await reasonsOf(tenant.orgId, started.import_id))[0]).toEqual({ row_number: 51, reason: ROLE_GONE_REASON });
  }, 180_000);

  it("an admin demoted to member mid-import: the remaining batches are refused, not written", async () => {
    const { tenant } = await newCompany();
    const { started, sent } = await start(tenant, goodRows(70));
    await deliver(IMPORT_QUEUE, [sent[0]]);
    await env.DB.prepare('UPDATE "member" SET "role" = \'member\' WHERE "organizationId" = ?1 AND "userId" = ?2').bind(tenant.orgId, tenant.userId).run();
    await deliver(IMPORT_QUEUE, [sent[1]]);
    expect(await ordersLike(tenant.orgId, `${started.import_id}-%`)).toBe(50);
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "refused", reason: ROLE_DEMOTED_REASON, done: 50, failed: 20 });
    // A refused import stays refused, even if the user is made admin again before a late redelivery.
    await env.DB.prepare('UPDATE "member" SET "role" = \'admin\' WHERE "organizationId" = ?1 AND "userId" = ?2').bind(tenant.orgId, tenant.userId).run();
    await deliver(IMPORT_QUEUE, [sent[1]], 2);
    expect(await ordersLike(tenant.orgId, `${started.import_id}-%`)).toBe(50);
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "refused", done: 50, failed: 20 });
  }, 180_000);

  it("a member (not an admin) cannot start an import at all", async () => {
    const owner = await newCompany();
    const member = await connectNewUser(clientId, { chooseOrgId: owner.user.orgId, afterSignUp: (userId) => addMember(owner.user.orgId, userId, "member") });
    useToken(member.accessToken);
    const result = (await callTool("bulk_import_orders", { csv: [HEADER, "M-1,2026-11-01,Harbor Mart,Black Tea 1kg,1"].join("\n") })).body.result;
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("403 Forbidden");
    expect(await ordersLike(owner.user.orgId, "M-1")).toBe(0);
  });
});

describe("retries, the dead-letter queue and producer failures all end in a terminal state", () => {
  it("the dead-letter consumer fails only rows that were never settled, and finishes the import", async () => {
    const { tenant } = await newCompany();
    const { started, sent } = await start(tenant, goodRows(60));
    await deliver(IMPORT_QUEUE, [sent[0]]);
    // Both messages arrive at the dead-letter queue: the first was already recorded and must stay so.
    const dead = await deliver(IMPORT_DLQ, [sent[0], sent[1]], 4);
    expect(dead.acked).toEqual(dead.ids);
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "done", done: 50, failed: 10, finished: true });
    expect(await ordersLike(tenant.orgId, `${started.import_id}-%`)).toBe(50);
    expect((await reasonsOf(tenant.orgId, started.import_id))[0]).toEqual({ row_number: 51, reason: DEAD_LETTER_REASON });
  }, 180_000);

  it("when the queue refuses the batches, the import fails at once with every row counted", async () => {
    const { tenant } = await newCompany();
    const { started, sent } = await start(tenant, [...goodRows(2), "X-1,2999-01-01,Harbor Mart,Black Tea 1kg,1"], capture(0));
    expect(started).toMatchObject({ status: "failed", reason: NOT_QUEUED_REASON });
    expect(sent).toEqual([]);
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "failed", done: 0, failed: 3, finished: true });
  });

  it("when only some batches were queued, their late messages write nothing to the failed import", async () => {
    const { tenant } = await newCompany();
    const { started, sent } = await start(tenant, goodRows(60), capture(1));
    expect(started.status).toBe("failed");
    expect(sent).toHaveLength(1);
    const late = await deliver(IMPORT_QUEUE, sent);
    expect(late.acked).toEqual(late.ids);
    expect(await ordersLike(tenant.orgId, `${started.import_id}-%`)).toBe(0);
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "failed", done: 0, failed: 60 });
  });
});

describe("reconciliation: no import stays unfinished, and nothing is recorded after it closes", () => {
  it("an import whose batches never arrived is closed: every unsettled row failed, done rows kept, later messages write nothing", async () => {
    const { tenant } = await newCompany();
    const { started, sent } = await start(tenant, goodRows(60));
    await deliver(IMPORT_QUEUE, [sent[0]]);
    // The second batch is lost (it ran out of retries on both queues). Reconciliation closes it.
    expect(await reconcileImport({ orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId }, started.import_id, neonPlacements)).toBe("closed-incomplete");
    const state = await stateOf(tenant.orgId, started.import_id);
    expect(state).toMatchObject({ status: "failed", reason: RECONCILE_REASON, done: 50, failed: 10, finished: true });
    expect(state.done + state.failed).toBe(state.total_rows);
    // The lost batch turns up after all: it must not record rows already reported as failed.
    const late = await deliver(IMPORT_QUEUE, [sent[1]], 5);
    expect(late.acked).toEqual(late.ids);
    expect(await ordersLike(tenant.orgId, `${started.import_id}-%`)).toBe(50);
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "failed", done: 50, failed: 10 });
  }, 180_000);

  it("an import stuck in queuing (queue and database both failed in the tool) is closed with every row counted", async () => {
    const { tenant } = await newCompany();
    const { started } = await start(tenant, goodRows(3));
    // Simulate the stall: put the import back in queuing, as if MARK_QUEUED and MARK_FAILED never ran.
    await withOwnerCommit(tenant.orgId, "UPDATE public.imports SET status = 'queuing' WHERE org_id = $1 AND import_id = $2", [started.import_id]);
    expect(await reconcileImport({ orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId }, started.import_id, neonPlacements)).toBe("closed-incomplete");
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "failed", done: 0, failed: 3, finished: true });
  });

  it("a complete import that missed its last status change is marked done; a finished one is left alone", async () => {
    const { tenant } = await newCompany();
    const envelope = { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId };
    const { started, sent } = await start(tenant, goodRows(2));
    await deliver(IMPORT_QUEUE, sent);
    expect(await reconcileImport(envelope, started.import_id, neonPlacements)).toBe("already-finished");
    await withOwnerCommit(tenant.orgId, "UPDATE public.imports SET status = 'queued', finished_at = NULL WHERE org_id = $1 AND import_id = $2", [started.import_id]);
    expect(await reconcileImport(envelope, started.import_id, neonPlacements)).toBe("completed");
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "done", done: 2, failed: 0 });
    // Someone else's envelope, or an import that was never created, is "not found" and changes nothing.
    expect(await reconcileImport({ ...envelope, userId: "someoneElse" }, started.import_id, neonPlacements)).toBe("not-found");
    expect(await reconcileImport(envelope, "IMP-FFFFFFFFFFFFFFFF", neonPlacements)).toBe("not-found");
  });

  it("end to end: the user's UserState alarm reconciles a registered import once it is due", async () => {
    const { tenant } = await newCompany();
    const realWatcher: ImportWatcher = { watchImport: (id, envelope) => userStateFor(tenant).watchImport(id, envelope) };
    const { started } = await start(tenant, goodRows(3), capture(), realWatcher);
    expect((await userStateFor(tenant).watches())[started.import_id]?.envelope.orgId).toBe(tenant.orgId);
    // Make it due now instead of in two hours, then fire the alarm (it may also fire on its own).
    await runInDurableObject(userStateFor(tenant), async (_o: UserState, state) => {
      const watches = (await state.storage.get<Record<string, { dueAt: number }>>("import-watches")) ?? {};
      for (const watch of Object.values(watches)) watch.dueAt = Date.now() - 1_000;
      await state.storage.put("import-watches", watches);
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(userStateFor(tenant));
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "failed", reason: RECONCILE_REASON, failed: 3 });
    expect((await userStateFor(tenant).watches())[started.import_id]).toBeUndefined();
  });
});

describe("the role is read after the import's lock is held, and a failed read writes nothing", () => {
  it("D1 failing inside the transaction rolls the batch back and retries it", async () => {
    const { tenant } = await newCompany();
    const { started, sent } = await start(tenant, goodRows(2));
    const d1Down = { async roleIn(): Promise<never> { throw new Error("D1_ERROR"); } };
    expect(await handleImportMessage(sent[0], { memberships: d1Down, placements: neonPlacements })).toEqual({ ack: false, note: "lookup-failed" });
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "queued", done: 0, failed: 0 });
    // With D1 back, the same message records the rows.
    expect(await handleImportMessage(sent[0], { memberships: d1Memberships(env.DB), placements: neonPlacements })).toEqual({ ack: true, note: "recorded" });
    expect(await stateOf(tenant.orgId, started.import_id)).toMatchObject({ status: "done", done: 2 });
  });
});

describe("over /mcp, with the real local queue", () => {
  it("bulk_import_orders answers at once with an import ID; get_import_status follows it to the end", async () => {
    const { user } = await newCompany();
    useToken(user.accessToken);
    const csv = [HEADER, "MCP-1,2026-11-01,Harbor Mart,Black Tea 1kg,2", "MCP-2,2026-11-01,Harbor Mart,Unicorn Milk,1", "MCP-3,2999-01-01,Harbor Mart,Black Tea 1kg,1"].join("\n");
    const started = (await confirmTool("bulk_import_orders", { csv }, "IMPORT")).body.result;
    expect(started?.isError).not.toBe(true);
    const importId = (started?.structuredContent as { import_id: string }).import_id;
    expect(importId).toMatch(/^IMP-[0-9A-F]{16}$/);

    type Status = { finished: boolean; rows_done: number; rows_failed: number; rows_pending: number; failures: { row: number; reason: string }[] };
    let status: Status | undefined;
    for (let i = 0; i < 30 && status?.finished !== true; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
      status = (await callTool("get_import_status", {})).body.result?.structuredContent as Status;
    }
    expect(status).toMatchObject({ finished: true, rows_done: 1, rows_failed: 2, rows_pending: 0 });
    expect(status?.failures.map((f) => f.row)).toEqual([2, 3]);
  }, 120_000);
});
