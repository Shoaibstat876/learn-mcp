import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newEventId, type EventOccurrence } from "../../src/events/catalog";
import {
  INBOX_MAX,
  SUBSCRIPTION_TTL_MS,
  WATCH_GIVE_UP_MISSING_MS,
  decodeCursor,
  deliverTo,
  emptyEventState,
  encodeCursor,
  pollFrom,
  watchBackoffMs,
  type EventState,
  type PollResult,
} from "../../src/events/inbox";
import { EVENT_RECHECK_RETRY_MS, userStateFor, type UserState } from "../../src/state/user-state";

// Step 15: the per-user side of events, with no database (npm run test:state, and CI).
// The pure inbox functions first, then the real UserState on local Durable Object storage.
// The offline configuration points Hyperdrive at an address nothing listens on, so the recovery
// alarm's outbox check fails like a database outage here; the Neon suite
// (test/events/events-flow.test.ts) covers the alarm finding real committed events.

// The Durable Object RPC stub can't type these (an optional-key record), so the tests name them.
const stateOf = async (stub: ReturnType<typeof userStateFor>) => (await stub.eventState()) as unknown as EventState;

let n = 0;
const fresh = () => {
  n += 1;
  const id = `${Date.now().toString(36)}e${n}`;
  return { orgId: `org${id}`, userId: `user${id}` };
};

const order = (ref = "SO-1"): EventOccurrence => ({
  eventId: newEventId(),
  name: "order.created",
  timestamp: "2026-12-09T10:00:00Z",
  data: { order_ref: ref, order_date: "2026-12-09", customer: "Harbor Mart", total: "10.00", currency: "USD" },
});
const threshold = (month = "2026-12"): EventOccurrence => ({
  eventId: newEventId(),
  name: "sales.threshold_reached",
  timestamp: "2026-12-09T10:00:00Z",
  data: { month, total: "1000.00", threshold: "500.00", currency: "USD" },
});

describe("the inbox (pure functions)", () => {
  it("stores an event only for a subscribed user, once per eventId", () => {
    const state = emptyEventState();
    const event = order();
    expect(deliverTo(state, event, 1000)).toBe("not-subscribed");
    pollFrom(state, { name: "order.created", cursor: null }, 1000);
    expect(deliverTo(state, event, 1001)).toBe("stored");
    expect(deliverTo(state, event, 1002)).toBe("duplicate");
    expect(state.items).toHaveLength(1);
  });

  it("keeps a subscription to one event from receiving the other", () => {
    const state = emptyEventState();
    pollFrom(state, { name: "order.created", cursor: null }, 0);
    expect(deliverTo(state, threshold(), 1)).toBe("not-subscribed");
  });

  it("lets a subscription lapse a day after the last poll", () => {
    const state = emptyEventState();
    pollFrom(state, { name: "order.created", cursor: null }, 0);
    expect(deliverTo(state, order(), SUBSCRIPTION_TTL_MS + 1)).toBe("not-subscribed");
  });

  it("refuses a second, different threshold event for a month already announced", () => {
    const state = emptyEventState();
    pollFrom(state, { name: "sales.threshold_reached", cursor: null }, 0);
    expect(deliverTo(state, threshold("2026-12"), 1)).toBe("stored");
    expect(deliverTo(state, threshold("2026-12"), 2)).toBe("duplicate");
    expect(deliverTo(state, threshold("2027-01"), 3)).toBe("stored");
  });

  it("starts from now with a null cursor, then returns what arrived after it, in order", () => {
    const state = emptyEventState();
    const first = pollFrom(state, { name: "order.created", cursor: null }, 0);
    expect(first.events).toEqual([]);
    const a = order("A");
    const b = order("B");
    deliverTo(state, a, 1);
    deliverTo(state, b, 2);
    const second = pollFrom(state, { name: "order.created", cursor: decodeCursor(first.cursor) }, 3);
    expect(second.events.map((e) => e.eventId)).toEqual([a.eventId, b.eventId]);
    expect(second).toMatchObject({ truncated: false, hasMore: false });
    const third = pollFrom(state, { name: "order.created", cursor: decodeCursor(second.cursor) }, 4);
    expect(third.events).toEqual([]);
  });

  it("pages with hasMore and maxEvents, never skipping an event", () => {
    const state = emptyEventState();
    const start = pollFrom(state, { name: "order.created", cursor: null }, 0);
    const ids = Array.from({ length: 5 }, (_, i) => {
      const e = order(`P${i}`);
      deliverTo(state, e, i + 1);
      return e.eventId;
    });
    const page1 = pollFrom(state, { name: "order.created", cursor: decodeCursor(start.cursor), maxEvents: 2 }, 10);
    expect(page1.hasMore).toBe(true);
    const page2 = pollFrom(state, { name: "order.created", cursor: decodeCursor(page1.cursor), maxEvents: 2 }, 10);
    const page3 = pollFrom(state, { name: "order.created", cursor: decodeCursor(page2.cursor), maxEvents: 2 }, 10);
    expect([...page1.events, ...page2.events, ...page3.events].map((e) => e.eventId)).toEqual(ids);
    expect(page3.hasMore).toBe(false);
  });

  it("reports truncated (not an error) for a cursor from before what is kept, or from the future", () => {
    const state = emptyEventState();
    pollFrom(state, { name: "order.created", cursor: null }, 0);
    for (let i = 0; i < INBOX_MAX + 5; i++) deliverTo(state, order(`T${i}`), i + 1);
    const old = pollFrom(state, { name: "order.created", cursor: 0 }, 500);
    expect(old.truncated).toBe(true);
    const future = pollFrom(state, { name: "order.created", cursor: 999_999 }, 500);
    expect(future.truncated).toBe(true);
    expect(future.events).toEqual([]);
  });

  it("encodes cursors opaquely and rejects ones it did not issue", () => {
    expect(decodeCursor(encodeCursor(42))).toBe(42);
    expect(decodeCursor("42")).toBeNull();
    expect(decodeCursor("c1--1")).toBeNull();
  });

  it("backs off from one minute to at most fifteen between checks of a watch", () => {
    expect(watchBackoffMs(0)).toBe(60_000);
    expect(watchBackoffMs(2)).toBe(240_000);
    expect(watchBackoffMs(20)).toBe(15 * 60_000);
  });
});

describe("UserState: delivery and polling", () => {
  it("delivers to a subscribed owner once, however many times the queue repeats it", async () => {
    const who = fresh();
    const stub = userStateFor(who);
    await stub.pollEvents(who, { name: "order.created", cursor: null });
    const event = order();
    expect(await stub.deliverEvent(who, event)).toBe("stored");
    expect(await stub.deliverEvent(who, event)).toBe("duplicate");
    expect(await stub.deliverEvent(who, event)).toBe("duplicate");
    const state = await stateOf(stub);
    expect(state.items.map((i) => i.eventId)).toEqual([event.eventId]);
  });

  it("refuses a recipient or caller that is not the object's owner (another company or user)", async () => {
    const who = fresh();
    const stub = userStateFor(who);
    await stub.pollEvents(who, { name: "order.created", cursor: null });
    const other = { orgId: `${who.orgId}x`, userId: who.userId };
    expect(await stub.deliverEvent(other, order())).toBe("not-subscribed");
    expect(await stub.pollEvents(other, { name: "order.created", cursor: 0 })).toBeNull();
    expect((await stateOf(stub)).items).toEqual([]);
  });

  it("keeps one company's events out of the same user id in another company", async () => {
    const { userId, orgId } = fresh();
    const inA = { orgId: `${orgId}A`, userId };
    const inB = { orgId: `${orgId}B`, userId };
    for (const who of [inA, inB]) await userStateFor(who).pollEvents(who, { name: "order.created", cursor: null });
    await userStateFor(inA).deliverEvent(inA, order("ONLY-A"));
    const fromB = (await userStateFor(inB).pollEvents(inB, { name: "order.created", cursor: 0 })) as unknown as PollResult;
    expect(fromB?.events).toEqual([]);
  });

  it("stores nothing for an owner who never subscribed", async () => {
    const who = fresh();
    expect(await userStateFor(who).deliverEvent(who, order())).toBe("not-subscribed");
  });
});

describe("UserState: outbox watches and the recovery alarm", () => {
  it("arms the alarm when a write registers its candidate events", async () => {
    const who = fresh();
    const stub = userStateFor(who);
    const envelope = { ...who, requestId: "req-watch" };
    expect(await stub.watchEvents("W-1", envelope, [newEventId()])).toBe(true);
    await runInDurableObject(stub, async (_instance: UserState, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it("drops the watch when the write recorded nothing, and narrows it to what was recorded", async () => {
    const who = fresh();
    const stub = userStateFor(who);
    const envelope = { ...who, requestId: "req-narrow" };
    const [a, b] = [newEventId(), newEventId()];
    await stub.watchEvents("W-none", envelope, [a]);
    await stub.settleEventWatch("W-none", []);
    await stub.watchEvents("W-some", envelope, [a, b]);
    await stub.settleEventWatch("W-some", [b]);
    const watches = await stub.eventWatches();
    expect(Object.keys(watches)).toEqual(["W-some"]);
    expect(watches["W-some"]).toMatchObject({ eventIds: [b], confirmed: true });
  });

  it("keeps a due watch and re-arms when the outbox can't be read (database down)", async () => {
    const who = fresh();
    const stub = userStateFor(who);
    await stub.watchEvents("W-down", { ...who, requestId: "req-down" }, [newEventId()]);
    await runInDurableObject(stub, async (_instance: UserState, state) => {
      const watches = (await state.storage.get<Record<string, { dueAt: number }>>("event-watches")) ?? {};
      (watches["W-down"] as { dueAt: number }).dueAt = Date.now() - 1;
      await state.storage.put("event-watches", watches);
      await state.storage.setAlarm(Date.now() - 1);
    });
    const before = Date.now();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const watch = (await stub.eventWatches())["W-down"];
    expect(watch).toBeDefined();
    expect(watch?.dueAt).toBeGreaterThanOrEqual(before + EVENT_RECHECK_RETRY_MS - 1000);
    await runInDurableObject(stub, async (_instance: UserState, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it("limits how many writes may wait at once, so a stuck outbox can't grow the object without bound", async () => {
    const who = fresh();
    const stub = userStateFor(who);
    const envelope = { ...who, requestId: "req-many" };
    let refused = false;
    for (let i = 0; i < 101 && !refused; i++) refused = !(await stub.watchEvents(`W-${i}`, envelope, [newEventId()]));
    expect(refused).toBe(true);
  });

  it("gives up on a missing, unconfirmed candidate only after the transaction must have ended", () => {
    expect(WATCH_GIVE_UP_MISSING_MS).toBeGreaterThanOrEqual(5 * 60_000);
  });
});
