import type { TenantEnvelope } from "../tenant";
import type { EventName, EventOccurrence } from "./catalog";

// Step 15: the per-user side of events, kept in the user's UserState Durable Object
// (org:<orgId>:user:<userId>). Pure functions over one state object, so they can be tested on
// their own; UserState reads the state, calls one of these, and writes it back in the same call
// (a Durable Object handles one call at a time while it works on its storage, so nothing races).
//
//   subscriptions   which events this user's client asked for (events/poll creates and refreshes
//                   one; it lapses SUBSCRIPTION_TTL_MS after the last poll). Company-scoped by the
//                   object's name: only events of the object's own company are ever delivered.
//   inbox           the events delivered to this user, each with a local sequence number that
//                   events/poll's opaque cursor points at. Kept for INBOX_RETENTION_MS, at most
//                   INBOX_MAX items.
//   seen            every eventId delivered here, so a duplicate delivery (the queue is at least
//                   once, the recovery alarm may resend) is ignored: the inbox never holds a copy.
//   thresholdSent   the last sales.threshold_reached per month (README: "the last threshold sent"),
//                   a delivery-side guard; the database is what allows one per company per month.

export const SUBSCRIPTION_TTL_MS = 24 * 60 * 60 * 1000;
export const INBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const INBOX_MAX = 100;
export const DEFAULT_MAX_EVENTS = 20;
export const MAX_EVENTS = 100;
/** How long a client should wait before its next poll. */
export const NEXT_POLL_MS = 10_000;

export interface InboxItem extends EventOccurrence {
  seq: number;
  receivedAt: number;
}

export interface EventState {
  nextSeq: number;
  /** The highest sequence number pruned away; a cursor below it has missed events. */
  floorSeq: number;
  items: InboxItem[];
  seen: Record<string, number>;
  thresholdSent: Record<string, string>;
  subscriptions: Partial<Record<EventName, { since: number; lastPolledAt: number }>>;
}

export function emptyEventState(): EventState {
  return { nextSeq: 1, floorSeq: 0, items: [], seen: {}, thresholdSent: {}, subscriptions: {} };
}

export type DeliverOutcome = "stored" | "duplicate" | "not-subscribed";

function subscribed(state: EventState, name: EventName, now: number): boolean {
  const sub = state.subscriptions[name];
  return sub !== undefined && now - sub.lastPolledAt < SUBSCRIPTION_TTL_MS;
}

/** One event arriving for this user. A copy of one already delivered changes nothing. */
export function deliverTo(state: EventState, event: EventOccurrence, now: number): DeliverOutcome {
  if (state.seen[event.eventId] !== undefined) return "duplicate";
  if (event.name === "sales.threshold_reached") {
    const month = String(event.data.month ?? "");
    const sent = state.thresholdSent[month];
    if (sent !== undefined && sent !== event.eventId) return "duplicate";
  }
  if (!subscribed(state, event.name, now)) return "not-subscribed";
  state.seen[event.eventId] = now;
  if (event.name === "sales.threshold_reached") state.thresholdSent[String(event.data.month)] = event.eventId;
  state.items.push({ ...event, seq: state.nextSeq, receivedAt: now });
  state.nextSeq += 1;
  prune(state, now);
  return "stored";
}

/** Drops what is too old (or over the cap), and lapsed subscriptions. */
export function prune(state: EventState, now: number): void {
  const keep = state.items.filter((item) => now - item.receivedAt < INBOX_RETENTION_MS).slice(-INBOX_MAX);
  for (const item of state.items) if (!keep.includes(item)) state.floorSeq = Math.max(state.floorSeq, item.seq);
  state.items = keep;
  for (const [id, at] of Object.entries(state.seen)) if (now - at >= INBOX_RETENTION_MS) delete state.seen[id];
  for (const [month, id] of Object.entries(state.thresholdSent)) if (state.seen[id] === undefined) delete state.thresholdSent[month];
  for (const name of Object.keys(state.subscriptions) as EventName[]) {
    const sub = state.subscriptions[name];
    if (sub !== undefined && now - sub.lastPolledAt >= SUBSCRIPTION_TTL_MS) delete state.subscriptions[name];
  }
}

/** True when nothing is left worth keeping (the object may then empty its storage). */
export function isIdle(state: EventState): boolean {
  return state.items.length === 0 && Object.keys(state.subscriptions).length === 0 && Object.keys(state.seen).length === 0;
}

/** The next moment something here expires, for the object's single alarm. */
export function nextExpiry(state: EventState): number | null {
  const times: number[] = [];
  for (const item of state.items) times.push(item.receivedAt + INBOX_RETENTION_MS);
  for (const at of Object.values(state.seen)) times.push(at + INBOX_RETENTION_MS);
  for (const sub of Object.values(state.subscriptions)) if (sub !== undefined) times.push(sub.lastPolledAt + SUBSCRIPTION_TTL_MS);
  return times.length === 0 ? null : Math.min(...times);
}

// ---- events/poll --------------------------------------------------------------------------------

const CURSOR = /^c1-(\d{1,15})$/;

export function encodeCursor(seq: number): string {
  return `c1-${seq}`;
}

/** The position an opaque cursor names, or null when it is not one of ours. */
export function decodeCursor(cursor: string): number | null {
  const match = CURSOR.exec(cursor);
  return match === null ? null : Number(match[1]);
}

export interface PollRequest {
  name: EventName;
  /** null: start from now. */
  cursor: number | null;
  maxEvents?: number;
  maxAgeMs?: number;
}

export interface PollResult {
  events: EventOccurrence[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

/**
 * One poll: refreshes (or creates) this user's subscription to `name`, then returns what arrived
 * after the cursor. A cursor below what is still kept, or from before the object was emptied,
 * comes back truncated with a fresh position, as the spec says (never an error).
 */
export function pollFrom(state: EventState, request: PollRequest, now: number): PollResult {
  const sub = state.subscriptions[request.name];
  state.subscriptions[request.name] = { since: sub?.since ?? now, lastPolledAt: now };
  prune(state, now);
  const head = state.nextSeq - 1;
  if (request.cursor === null) {
    return { events: [], cursor: encodeCursor(head), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS };
  }
  let from = request.cursor;
  let truncated = false;
  if (from > head || from < state.floorSeq) {
    // From the future (the object was emptied and started again) or from before what is kept.
    truncated = true;
    from = from > head ? head : state.floorSeq;
  }
  let matching = state.items.filter((item) => item.name === request.name && item.seq > from);
  if (request.maxAgeMs !== undefined) {
    const oldest = now - request.maxAgeMs;
    const fresh = matching.filter((item) => item.receivedAt >= oldest);
    if (fresh.length < matching.length) truncated = true;
    matching = fresh;
  }
  const max = Math.min(request.maxEvents ?? DEFAULT_MAX_EVENTS, MAX_EVENTS);
  const page = matching.slice(0, max);
  const hasMore = matching.length > page.length;
  const last = page.at(-1);
  // With more to come, the cursor stops after the last event returned; otherwise everything up to
  // the head has been seen for this event (later items are other events), so it moves to the head.
  const cursor = hasMore && last !== undefined ? encodeCursor(last.seq) : encodeCursor(Math.max(from, head));
  return {
    events: page.map(({ eventId, name, timestamp, data }) => ({ eventId, name, timestamp, data })),
    cursor,
    truncated,
    hasMore,
    nextPollMs: NEXT_POLL_MS,
  };
}

// ---- Outbox watches (recovery) ------------------------------------------------------------------

/** A write's events, registered BEFORE its transaction so a committed event can never be stranded. */
export interface EventWatch {
  envelope: TenantEnvelope;
  /** Candidate ids before the commit; exactly the recorded ones once the writer confirmed them. */
  eventIds: string[];
  /** True once the writer reported which ids were recorded (a missing one can then be ignored). */
  confirmed: boolean;
  firstSeen: number;
  dueAt: number;
  attempts: number;
}

/** How long after a write its events are first checked. */
export const WATCH_FIRST_CHECK_MS = 60_000;
/** An unconfirmed candidate still missing after this long belongs to a transaction that never committed. */
export const WATCH_GIVE_UP_MISSING_MS = 10 * 60 * 1000;
/** At most this many writes of one user may be waiting for their events to be confirmed at once. */
export const MAX_EVENT_WATCHES = 100;

/** 1, 2, 4 ... up to 15 minutes between checks of the same watch. */
export function watchBackoffMs(attempts: number): number {
  return Math.min(15 * 60 * 1000, WATCH_FIRST_CHECK_MS * 2 ** Math.max(0, attempts));
}
