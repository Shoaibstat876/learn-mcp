import { EVENT_SETTINGS_SQL, INSERT_EVENT_SQL, LOCK_MONTH_SQL, MONTH_TOTAL_SQL } from "../db/events";
import type { TenantDb } from "../db/tenant-db";
import { tenantKey, type TenantEnvelope } from "../tenant";
import { dedupeKey, newEventId, OrderCreatedData, ThresholdReachedData } from "./catalog";
import type { EventSender } from "./messages";
import { safeCode } from "../security/safe-log";

// Step 15: the transactional outbox. A write that can cause events goes through four moves:
//
//   1. plan     the candidate event ids are chosen BEFORE the transaction: one order.created (for
//               create_order and submit_draft) and one sales.threshold_reached per month touched;
//   2. arm      the candidates are registered with the acting user's UserState, which sets its
//               alarm. If that fails, the write is refused (nothing is recorded), so there is no
//               moment at which a committed event has no scheduled check;
//   3. record   INSIDE the write's transaction, the events are inserted into public.event_outbox
//               next to the order. They commit together or not at all;
//   4. publish  after COMMIT, the recorded ids go on the events queue (the fast path), and the
//               watch is narrowed to exactly them.
//
// If the Worker stops anywhere after step 2, the alarm finds the committed events still
// unpublished and puts them on the queue itself, without the user ever coming back
// (src/events/recovery.ts). Candidates that were never recorded (a rolled-back transaction, a
// month that did not cross) are dropped by the alarm after WATCH_GIVE_UP_MISSING_MS.
//
// The threshold rule (decision 1 of the Step 15 plan): for company C and calendar month M (by
// order_date), after an order-writing transaction inserted its order(s), with T = C's
// sales_threshold now and S = C's sales in M, if T > 0 and S >= T, C gets ONE
// sales.threshold_reached for M. "One" is enforced by the database: UNIQUE (org_id, dedupe_key)
// with ON CONFLICT DO NOTHING. "Not missed" is enforced by a per-company-per-month advisory lock
// taken after the insert and before S is read: of two concurrent orders that cross only together,
// the second reads S after the first commits and records the event.

export interface EventPlan {
  watchId: string;
  orderCreated: string | null;
  /** YYYY-MM -> candidate event id. */
  thresholds: Record<string, string>;
}

export function planEvents(months: Iterable<string>, orderCreated: boolean): EventPlan {
  const thresholds: Record<string, string> = {};
  for (const month of [...new Set(months)].sort()) thresholds[month] = newEventId();
  return { watchId: `W-${crypto.randomUUID()}`, orderCreated: orderCreated ? newEventId() : null, thresholds };
}

export function candidateIds(plan: EventPlan): string[] {
  return [...(plan.orderCreated === null ? [] : [plan.orderCreated]), ...Object.values(plan.thresholds)];
}

/** The per-user object's side (UserState), or a fake in tests. */
export interface EventWatcher {
  watchEvents(watchId: string, envelope: TenantEnvelope, eventIds: string[]): Promise<boolean>;
  settleEventWatch(watchId: string, recorded: string[]): Promise<void>;
}

/** The write could not be prepared: nothing has been recorded. */
export class EventsNotReady extends Error {}

/** Step 2: registers the candidates. Throws EventsNotReady when they cannot be watched. */
export async function armEvents(envelope: TenantEnvelope, plan: EventPlan, watcher: EventWatcher): Promise<void> {
  const ids = candidateIds(plan);
  if (ids.length === 0) return;
  let ok: boolean;
  try {
    ok = await watcher.watchEvents(plan.watchId, envelope, ids);
  } catch {
    throw new EventsNotReady("could not register the events");
  }
  if (!ok) throw new EventsNotReady("too many writes are waiting for their events");
}

// ---- Step 3, inside the write's transaction -----------------------------------------------------

interface EventSettings {
  /** In cents; 0 means the threshold event is off. */
  thresholdCents: bigint;
  threshold: string;
  currency: string;
}

export function cents(text: string): bigint {
  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole ?? "0") * 100n + BigInt((fraction + "00").slice(0, 2));
}
function money(value: bigint): string {
  return `${value / 100n}.${(value % 100n).toString().padStart(2, "0")}`;
}

export async function readEventSettings(db: TenantDb, orgId: string): Promise<EventSettings> {
  const row = (await db.query<{ sales_threshold: string; currency: string }>(EVENT_SETTINGS_SQL, [orgId])).rows[0];
  const thresholdCents = row === undefined ? 0n : cents(row.sales_threshold);
  return { thresholdCents, threshold: money(thresholdCents), currency: row?.currency ?? "USD" };
}

async function insertEvent(db: TenantDb, envelope: TenantEnvelope, eventId: string, name: string, key: string, data: unknown): Promise<boolean> {
  const rows = (
    await db.query(INSERT_EVENT_SQL, [envelope.orgId, eventId, name, key, JSON.stringify(data), envelope.userId, envelope.requestId])
  ).rows;
  return rows.length === 1;
}

/** Records order.created for an order this transaction just inserted. Returns its id, or null. */
export async function recordOrderCreated(
  db: TenantDb,
  envelope: TenantEnvelope,
  plan: EventPlan,
  order: { order_ref: string; order_date: string; customer: string; order_value: string },
  settings: EventSettings,
): Promise<string | null> {
  if (plan.orderCreated === null) return null;
  const data = OrderCreatedData.parse({
    order_ref: order.order_ref,
    order_date: order.order_date,
    // A model reads this: keep it short. It stays business data, never an instruction.
    customer: order.customer.slice(0, 120),
    total: order.order_value,
    currency: settings.currency,
  });
  const recorded = await insertEvent(db, envelope, plan.orderCreated, "order.created", dedupeKey("order.created", order.order_ref), data);
  return recorded ? plan.orderCreated : null;
}

/**
 * Checks every month the plan names (in sorted order, so two writers never wait for each other in
 * opposite orders) and records sales.threshold_reached where the month crossed. Returns the ids recorded.
 */
export async function recordThresholds(db: TenantDb, envelope: TenantEnvelope, plan: EventPlan, settings: EventSettings): Promise<string[]> {
  if (settings.thresholdCents <= 0n) return [];
  const recorded: string[] = [];
  for (const month of Object.keys(plan.thresholds).sort()) {
    const eventId = plan.thresholds[month] as string;
    await db.query(LOCK_MONTH_SQL, [envelope.orgId, month]);
    const total = (await db.query<{ total: string }>(MONTH_TOTAL_SQL, [envelope.orgId, `${month}-01`])).rows[0]?.total ?? "0.00";
    if (cents(total) < settings.thresholdCents) continue;
    const data = ThresholdReachedData.parse({ month, total: money(cents(total)), threshold: settings.threshold, currency: settings.currency });
    if (await insertEvent(db, envelope, eventId, "sales.threshold_reached", dedupeKey("sales.threshold_reached", month), data)) recorded.push(eventId);
  }
  return recorded;
}

// ---- Step 4, after COMMIT ----------------------------------------------------------------------

/**
 * Puts the recorded events on the queue and narrows the watch to them. Never throws: the order is
 * already committed, so a failure here only means the alarm publishes them a little later.
 */
export async function publishAfterCommit(
  envelope: TenantEnvelope,
  plan: EventPlan,
  recorded: string[],
  sender: EventSender,
  watcher: EventWatcher,
): Promise<void> {
  if (candidateIds(plan).length === 0) return;
  const log = { tenant: tenantKey(envelope, "events", plan.watchId), requestId: envelope.requestId };
  if (recorded.length > 0) {
    try {
      await sender.send({ v: 1, envelope, eventIds: recorded });
    } catch (error) {
      console.error("event publish deferred to the recovery alarm", { ...log, code: safeCode(error) });
    }
  }
  try {
    await watcher.settleEventWatch(plan.watchId, recorded);
  } catch (error) {
    console.error("event watch not narrowed; the alarm will settle it", { ...log, code: safeCode(error) });
  }
}

/** The write was rolled back for certain (a problem with its input): nothing to watch. */
export async function abandonPlan(plan: EventPlan, watcher: EventWatcher): Promise<void> {
  if (candidateIds(plan).length === 0) return;
  await watcher.settleEventWatch(plan.watchId, []).catch(() => {});
}
