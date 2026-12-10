import { createExecutionContext, createMessageBatch, getQueueResult, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import worker from "../../src/index";
import { d1Memberships } from "../../src/auth/memberships";
import { MONTH_TOTAL_SQL } from "../../src/db/events";
import { forTenant, neonPlacements } from "../../src/db/tenant-db";
import { dedupeKey } from "../../src/events/catalog";
import type { EventState, EventWatch, PollResult } from "../../src/events/inbox";
import { EVENTS_DLQ, EVENTS_QUEUE, type EventMessage, type EventSender } from "../../src/events/messages";
import { recordOrderWithEvents } from "../../src/events/order-events";
import { cents, planEvents, readEventSettings, recordOrderCreated, type EventWatcher } from "../../src/events/outbox";
import { recheckEvents } from "../../src/events/recovery";
import { handleImportMessage } from "../../src/imports/consumer";
import { CSV_HEADER, parseImportCsv } from "../../src/imports/csv";
import type { ImportMessage } from "../../src/imports/messages";
import { startImport, type ImportSender } from "../../src/imports/producer";
import { userStateFor, type UserState } from "../../src/state/user-state";
import { OrderProblem, recordOrder, type CreateOrderArgs } from "../../src/tools/create-order";
import { toEnvelope, type Tenant } from "../../src/tenant";
import { connectNewUser, reconnect, registerClient, type SignedInUser } from "../auth-helpers";
import { callTool, eventRequest, mcpRaw, useToken } from "../mcp";
import { seedCompany, seedDedicatedCompany, withOwnerRollback, withWriteClient, type TestDatabase } from "../sales-helpers";

// Step 15: business events end to end, against real Postgres (the step-15-test Neon branch, reset
// and migrated before the run), the local D1 sign-in database and local Durable Objects.
//
// Most tests drive the halves directly, so each step is deterministic:
//   writer    recordOrderWithEvents(...) with a sender and a watcher that CAPTURE what they are given;
//   consumer  the Worker's own queue() handler, given those messages as a batch (createMessageBatch);
//   reader    events/poll through /mcp (real sign-in, real membership check) or the user's UserState.
// One test goes through create_order and the real local queue instead, and waits for delivery.

const TODAY = new Date().toISOString().slice(0, 10);
const MONTH = TODAY.slice(0, 7);

let clientId: string;
afterEach(() => useToken(undefined));
beforeAll(async () => {
  clientId = await registerClient();
});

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

/** Sets the company's monthly sales threshold (0 turns the event off). Shared database: settings live there. */
async function setThreshold(orgId: string, threshold: string): Promise<void> {
  await withWriteClient((client) =>
    client.query(
      `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
       VALUES ($1, 'USD', 1, $2, 'test') ON CONFLICT (org_id) DO UPDATE SET sales_threshold = EXCLUDED.sales_threshold`,
      [orgId, threshold],
    ),
  );
}

type OutboxRow = { event_id: string; name: string; dedupe_key: string; data: Record<string, unknown>; published: boolean; dead: boolean; actor_user_id: string };
/** The company's outbox, read as the owner (no row-level security) to see the truth. */
function outbox(orgId: string, database: TestDatabase = "shared"): Promise<OutboxRow[]> {
  return withOwnerRollback(
    async (client) =>
      (
        await client.query<OutboxRow>(
          `SELECT event_id, name, dedupe_key, data, actor_user_id, published_at IS NOT NULL AS published, dead_lettered_at IS NOT NULL AS dead
           FROM public.event_outbox WHERE org_id = $1 ORDER BY seq`,
          [orgId],
        )
      ).rows,
    database,
  );
}

function monthTotal(tenant: Tenant): Promise<string> {
  return forTenant(tenant, "read", async (db) => (await db.query<{ total: string }>(MONTH_TOTAL_SQL, [tenant.orgId, `${MONTH}-01`])).rows[0]?.total ?? "0.00");
}

function capture(): EventSender & { sent: EventMessage[] } {
  const sent: EventMessage[] = [];
  return { sent, send: async (message) => void sent.push(message) };
}
function recordWatcher(): EventWatcher & { watches: Map<string, string[]> } {
  const watches = new Map<string, string[]>();
  return {
    watches,
    watchEvents: async (id, _envelope, ids) => (watches.set(id, ids), true),
    settleEventWatch: async (id, recorded) => void (recorded.length === 0 ? watches.delete(id) : watches.set(id, recorded)),
  };
}

const ref = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const order = (orderRef: string, quantity = 1): CreateOrderArgs => ({ order_ref: orderRef, customer: "Harbor Mart", order_date: TODAY, items: [{ product: "Black Tea 1kg", quantity }] });

let messageCounter = 0;
/** Delivers messages to the Worker's queue() handler as one batch, as Cloudflare would. */
async function deliver(queue: string, bodies: unknown[]) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => {
      messageCounter += 1;
      return { id: `e-${messageCounter}`, timestamp: new Date(), body, attempts: 1 };
    }),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, env, ctx);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks.length, retried: result.retryMessages.length };
}

async function subscribe(who: { orgId: string; userId: string }, name: "order.created" | "sales.threshold_reached" = "order.created"): Promise<number> {
  const first = (await userStateFor(who).pollEvents(who, { name, cursor: null })) as unknown as PollResult;
  return Number(first.cursor.slice(3));
}
async function inbox(who: { orgId: string; userId: string }): Promise<EventState> {
  return (await userStateFor(who).eventState()) as unknown as EventState;
}

describe("order.created", () => {
  it("is recorded in the order's transaction, published, and delivered once to a subscribed member", async () => {
    const { tenant } = await newCompany();
    await subscribe(tenant);
    const sender = capture();
    const watcher = recordWatcher();
    const created = await recordOrderWithEvents(tenant, order(ref("EV")), TODAY, { sender, watcher });

    const rows = await outbox(tenant.orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "order.created", dedupe_key: `order.created:${created.order_ref}`, published: false, actor_user_id: tenant.userId });
    expect(rows[0]?.data).toMatchObject({ order_ref: created.order_ref, customer: created.customer, total: created.order_value, order_date: TODAY });
    // After commit: exactly the recorded id went to the queue, and the watch was narrowed to it.
    expect(sender.sent).toEqual([{ v: 1, envelope: toEnvelope(tenant), eventIds: [rows[0]?.event_id] }]);
    expect([...watcher.watches.values()]).toEqual([[rows[0]?.event_id]]);

    expect(await deliver(EVENTS_QUEUE, sender.sent)).toEqual({ acked: 1, retried: 0 });
    expect((await outbox(tenant.orgId))[0]?.published).toBe(true);
    expect((await inbox(tenant)).items.map((i) => i.eventId)).toEqual([rows[0]?.event_id]);
  });

  it("is delivered again harmlessly: a repeated message, or one re-sent before it was marked published, adds no copy", async () => {
    const { tenant } = await newCompany();
    await subscribe(tenant);
    const sender = capture();
    await recordOrderWithEvents(tenant, order(ref("DUP")), TODAY, { sender, watcher: recordWatcher() });
    await deliver(EVENTS_QUEUE, [...sender.sent, ...sender.sent]);
    // As if the consumer stopped between delivering and marking published: the message comes back.
    await withWriteClient((client) => client.query("UPDATE public.event_outbox SET published_at = NULL WHERE org_id = $1", [tenant.orgId]));
    await deliver(EVENTS_QUEUE, sender.sent);
    expect((await inbox(tenant)).items).toHaveLength(1);
    expect((await outbox(tenant.orgId))[0]?.published).toBe(true);
  });

  it("is recorded in a dedicated company's own database", async () => {
    const { tenant } = await newCompany("enterprise");
    const sender = capture();
    await recordOrderWithEvents(tenant, order(ref("ENT")), TODAY, { sender, watcher: recordWatcher() });
    expect((await outbox(tenant.orgId, "enterprise")).map((r) => r.name)).toEqual(["order.created"]);
    expect(await outbox(tenant.orgId, "shared")).toEqual([]);
    expect(await deliver(EVENTS_QUEUE, sender.sent)).toEqual({ acked: 1, retried: 0 });
  });
});

describe("rollback", () => {
  it("an order refused for its input records no event and leaves nothing to watch", async () => {
    const { tenant } = await newCompany();
    const sender = capture();
    const watcher = recordWatcher();
    const bad = { ...order(ref("BAD")), items: [{ product: "No Such Product", quantity: 1 }] };
    await expect(recordOrderWithEvents(tenant, bad, TODAY, { sender, watcher })).rejects.toBeInstanceOf(OrderProblem);
    expect(await outbox(tenant.orgId)).toEqual([]);
    expect(sender.sent).toEqual([]);
    expect(watcher.watches.size).toBe(0);
  });

  it("a transaction that fails after its event was inserted keeps neither the order nor the event", async () => {
    const { tenant } = await newCompany();
    const plan = planEvents([MONTH], true);
    const orderRef = ref("RB");
    await expect(
      forTenant(tenant, "write", async (db) => {
        const created = await recordOrder(db, tenant.orgId, order(orderRef), TODAY);
        expect(await recordOrderCreated(db, toEnvelope(tenant), plan, created, await readEventSettings(db, tenant.orgId))).toBe(plan.orderCreated);
        throw new Error("failure after the event insert");
      }),
    ).rejects.toThrow("failure after the event insert");
    expect(await outbox(tenant.orgId)).toEqual([]);
    const orders = await withOwnerRollback(async (c) => (await c.query("SELECT 1 FROM public.orders WHERE org_id = $1 AND order_ref = $2", [tenant.orgId, orderRef])).rowCount);
    expect(orders).toBe(0);
  });
});

describe("sales.threshold_reached", () => {
  it("is recorded once when a month crosses the threshold, and not again for later orders that month", async () => {
    const { tenant } = await newCompany();
    await setThreshold(tenant.orgId, "0.01");
    const sender = capture();
    await recordOrderWithEvents(tenant, order(ref("TH1")), TODAY, { sender, watcher: recordWatcher() });
    await recordOrderWithEvents(tenant, order(ref("TH2")), TODAY, { sender, watcher: recordWatcher() });
    const rows = (await outbox(tenant.orgId)).filter((r) => r.name === "sales.threshold_reached");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ dedupe_key: dedupeKey("sales.threshold_reached", MONTH) });
    expect(rows[0]?.data).toMatchObject({ month: MONTH, threshold: "0.01", currency: "USD" });
  });

  it("is never recorded while the threshold is 0 (off)", async () => {
    const { tenant } = await newCompany();
    await setThreshold(tenant.orgId, "0");
    await recordOrderWithEvents(tenant, order(ref("OFF"), 50), TODAY, { sender: capture(), watcher: recordWatcher() });
    expect((await outbox(tenant.orgId)).map((r) => r.name)).toEqual(["order.created"]);
  });

  it("is recorded exactly once when two concurrent orders cross the threshold only together", async () => {
    const { tenant } = await newCompany();
    await setThreshold(tenant.orgId, "0");
    // One order's value, from a probe in an earlier month (so this month's total is untouched).
    const probe = await recordOrderWithEvents(tenant, { ...order(ref("PROBE")), order_date: "2026-01-15" }, "2026-01-15", { sender: capture(), watcher: recordWatcher() });
    const price = cents(probe.order_value);
    const before = cents(await monthTotal(tenant));
    // Either order alone stays below; both together reach it.
    const threshold = before + (price * 3n) / 2n;
    await setThreshold(tenant.orgId, `${threshold / 100n}.${(threshold % 100n).toString().padStart(2, "0")}`);
    await Promise.all([
      recordOrderWithEvents({ ...tenant, requestId: "c1" }, order(ref("CA")), TODAY, { sender: capture(), watcher: recordWatcher() }),
      recordOrderWithEvents({ ...tenant, requestId: "c2" }, order(ref("CB")), TODAY, { sender: capture(), watcher: recordWatcher() }),
    ]);
    const crossings = (await outbox(tenant.orgId)).filter((r) => r.name === "sales.threshold_reached");
    expect(crossings).toHaveLength(1);
    expect(cents(String(crossings[0]?.data.total))).toBeGreaterThanOrEqual(threshold);
  });

  it("counts a bulk import: the batch that crosses records the event, and imports record no order.created", async () => {
    const { tenant } = await newCompany();
    await setThreshold(tenant.orgId, "0.01");
    const lines = [0, 1, 2].map((i) => `${ref(`IMP${i}`)},${TODAY},Harbor Mart,Black Tea 1kg,1`);
    const parsed = parseImportCsv([CSV_HEADER.join(","), ...lines].join("\n"), TODAY);
    if (!parsed.ok) throw new Error(parsed.error);
    const queued: ImportMessage[] = [];
    const importSender: ImportSender = { sendBatch: async (messages) => void queued.push(...[...messages].map((m) => m.body)) };
    await startImport(tenant, parsed, importSender, { watchImport: async () => true });
    const sender = capture();
    const deps = { memberships: d1Memberships(env.DB), placements: neonPlacements, events: { sender, watcherFor: () => recordWatcher() } };
    for (const message of queued) expect(await handleImportMessage(message, deps)).toMatchObject({ ack: true });
    // A repeated import message records nothing new (its rows are done), and no second event.
    for (const message of queued) await handleImportMessage(message, deps);
    const rows = await outbox(tenant.orgId);
    expect(rows.map((r) => r.name)).toEqual(["sales.threshold_reached"]);
    expect(sender.sent.flatMap((m) => m.eventIds)).toEqual([rows[0]?.event_id]);
  });
});

describe("recovery: the alarm publishes what the Worker did not", () => {
  it("waits while the order's transaction is still open (alarm before commit), then re-sends once it has committed", async () => {
    const { tenant } = await newCompany();
    const envelope = toEnvelope(tenant);
    const plan = planEvents([MONTH], true);
    const ids = [plan.orderCreated as string];
    const now = Date.now();
    const watch: EventWatch = { envelope, eventIds: ids, confirmed: false, firstSeen: now, dueAt: now, attempts: 0 };

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let inserted!: () => void;
    const insertedYet = new Promise<void>((resolve) => (inserted = resolve));
    const writer = forTenant(tenant, "write", async (db) => {
      const created = await recordOrder(db, tenant.orgId, order(ref("OPEN")), TODAY);
      await recordOrderCreated(db, envelope, plan, created, await readEventSettings(db, tenant.orgId));
      inserted();
      await gate; // the transaction stays open here
    });
    await insertedYet;
    const early = capture();
    expect(await recheckEvents(watch, neonPlacements, early, Date.now())).toBe("waiting");
    expect(early.sent).toEqual([]);

    release();
    await writer; // COMMIT; the "Worker" then stops: nothing is sent and the watch is never narrowed
    const late = capture();
    expect(await recheckEvents(watch, neonPlacements, late, Date.now())).toBe("resent");
    expect(late.sent).toEqual([{ v: 1, envelope, eventIds: ids }]);

    // Once delivered (marked published), the watch is done.
    await deliver(EVENTS_QUEUE, late.sent);
    expect(await recheckEvents(watch, neonPlacements, capture(), Date.now())).toBe("done");
  });

  it("forgets an unconfirmed candidate that never appeared, but only after the transaction must have ended", async () => {
    const { tenant } = await newCompany();
    const plan = planEvents([MONTH], true);
    const watch: EventWatch = { envelope: toEnvelope(tenant), eventIds: [plan.orderCreated as string], confirmed: false, firstSeen: Date.now() - 11 * 60_000, dueAt: 0, attempts: 3 };
    expect(await recheckEvents(watch, neonPlacements, capture(), Date.now())).toBe("done");
    expect(await recheckEvents({ ...watch, firstSeen: Date.now() }, neonPlacements, capture(), Date.now())).toBe("waiting");
  });

  it("runs in the user's UserState alarm with nobody present, and the real queue then delivers the event", async () => {
    const { tenant } = await newCompany();
    await subscribe(tenant);
    const envelope = toEnvelope(tenant);
    const stub = userStateFor(tenant);
    // A real watch on the real object, then a commit after which the Worker "stops" (no publish).
    const plan = planEvents([MONTH], true);
    await stub.watchEvents(plan.watchId, envelope, [plan.orderCreated as string]);
    await forTenant(tenant, "write", async (db) => {
      const created = await recordOrder(db, tenant.orgId, order(ref("ALARM")), TODAY);
      await recordOrderCreated(db, envelope, plan, created, await readEventSettings(db, tenant.orgId));
    });
    await runInDurableObject(stub, async (_instance: UserState, state) => {
      const watches = (await state.storage.get<Record<string, EventWatch>>("event-watches")) ?? {};
      (watches[plan.watchId] as EventWatch).dueAt = Date.now() - 1;
      await state.storage.put("event-watches", watches);
      await state.storage.setAlarm(Date.now() - 1);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.eventWatches())[plan.watchId]).toMatchObject({ attempts: 1 });
    // The alarm put it on the real local events queue; its consumer delivers it and marks it published.
    for (let i = 0; i < 40 && !(await outbox(tenant.orgId))[0]?.published; i++) await new Promise((r) => setTimeout(r, 250));
    expect((await outbox(tenant.orgId))[0]?.published).toBe(true);
    expect((await inbox(tenant)).items.map((x) => x.eventId)).toEqual([plan.orderCreated]);
  });

  it("stops re-sending events whose message was dead-lettered", async () => {
    const { tenant } = await newCompany();
    const sender = capture();
    await recordOrderWithEvents(tenant, order(ref("DLQ")), TODAY, { sender, watcher: recordWatcher() });
    expect(await deliver(EVENTS_DLQ, sender.sent)).toEqual({ acked: 1, retried: 0 });
    expect((await outbox(tenant.orgId))[0]).toMatchObject({ dead: true, published: false });
    const watch: EventWatch = { envelope: toEnvelope(tenant), eventIds: sender.sent[0]?.eventIds ?? [], confirmed: true, firstSeen: 0, dueAt: 0, attempts: 0 };
    const again = capture();
    expect(await recheckEvents(watch, neonPlacements, again, Date.now())).toBe("done");
    expect(again.sent).toEqual([]);
  });
});

describe("authority and isolation", () => {
  it("events/poll through /mcp: a member subscribes and receives; once removed, they lose access and receive nothing", async () => {
    const { user: admin, tenant } = await newCompany();
    const other = await connectNewUser(clientId);
    await addMember(tenant.orgId, other.userId, "member");
    const member = await reconnect(other, clientId, tenant.orgId);

    const cursors: Record<string, string> = {};
    for (const who of [admin, member]) {
      useToken(who.accessToken);
      const first = await eventRequest<PollResult>("events/poll", { name: "order.created", arguments: {}, cursor: null });
      cursors[who.userId] = (first.body.result as PollResult).cursor;
    }
    // The member is removed before the order's event is delivered.
    await env.DB.prepare('DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(tenant.orgId, member.userId).run();
    const sender = capture();
    await recordOrderWithEvents(tenant, order(ref("RM")), TODAY, { sender, watcher: recordWatcher() });
    await deliver(EVENTS_QUEUE, sender.sent);

    useToken(admin.accessToken);
    const got = await eventRequest<PollResult>("events/poll", { name: "order.created", arguments: {}, cursor: cursors[admin.userId] });
    expect((got.body.result as PollResult).events.map((e) => e.eventId)).toEqual(sender.sent[0]?.eventIds);

    useToken(member.accessToken);
    expect((await mcpRaw("events/poll", { name: "order.created", arguments: {}, cursor: cursors[member.userId] })).status).toBe(401);
    expect((await inbox({ orgId: tenant.orgId, userId: member.userId })).items).toEqual([]);
  });

  it("a message naming another company's events delivers nothing: the envelope's company can't see them", async () => {
    const x = await newCompany();
    const y = await newCompany();
    await subscribe(x.tenant);
    const ySender = capture();
    await recordOrderWithEvents(y.tenant, order(ref("Y")), TODAY, { sender: ySender, watcher: recordWatcher() });
    const forged: EventMessage = { v: 1, envelope: toEnvelope(x.tenant), eventIds: ySender.sent[0]?.eventIds ?? [] };
    expect(await deliver(EVENTS_QUEUE, [forged])).toEqual({ acked: 1, retried: 0 });
    expect((await inbox(x.tenant)).items).toEqual([]);
    expect((await outbox(y.tenant.orgId))[0]?.published).toBe(false);
    // Y's own message reaches Y's members only.
    await deliver(EVENTS_QUEUE, ySender.sent);
    expect((await inbox(x.tenant)).items).toEqual([]);
    expect((await outbox(y.tenant.orgId))[0]?.published).toBe(true);
  });

  it("list_recent_events shows only the caller's company, newest first, with paging", async () => {
    const { user, tenant } = await newCompany();
    const other = await newCompany();
    for (const r of ["L1", "L2", "L3"]) await recordOrderWithEvents(tenant, order(ref(r)), TODAY, { sender: capture(), watcher: recordWatcher() });
    await recordOrderWithEvents(other.tenant, order("OTHER-SECRET-1"), TODAY, { sender: capture(), watcher: recordWatcher() });
    useToken(user.accessToken);
    const page1 = await callTool("list_recent_events", { limit: 2 });
    const s1 = page1.body.result?.structuredContent as { events: { eventId: string; delivered: boolean }[]; next_before: string | null };
    expect(s1.events).toHaveLength(2);
    expect(s1.next_before).not.toBeNull();
    const page2 = await callTool("list_recent_events", { limit: 2, before: s1.next_before });
    const s2 = page2.body.result?.structuredContent as { events: { eventId: string }[]; next_before: string | null };
    expect(s2.events).toHaveLength(1);
    expect(s2.next_before).toBeNull();
    const all = (await outbox(tenant.orgId)).map((r) => r.event_id).reverse();
    expect([...s1.events, ...s2.events].map((e) => e.eventId)).toEqual(all);
    expect(JSON.stringify([page1.body, page2.body])).not.toContain("OTHER-SECRET-1");
  });

  it("create_order through /mcp records the event and the real queue delivers it to the subscriber", async () => {
    const { user, tenant } = await newCompany();
    useToken(user.accessToken);
    const start = await eventRequest<PollResult>("events/poll", { name: "order.created", arguments: {}, cursor: null });
    const cursor = (start.body.result as PollResult).cursor;
    const orderRef = ref("LIVE");
    const created = await callTool("create_order", order(orderRef));
    expect(created.body.result?.isError).not.toBe(true);
    let events: PollResult["events"] = [];
    for (let i = 0; i < 40 && events.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 250));
      events = ((await eventRequest<PollResult>("events/poll", { name: "order.created", arguments: {}, cursor })).body.result as PollResult).events;
    }
    expect(events.map((e) => e.data.order_ref)).toEqual([orderRef]);
    expect((await outbox(tenant.orgId))[0]?.published).toBe(true);
  });
});
