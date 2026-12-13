import { DurableObject, env } from "cloudflare:workers";
import { neonPlacements } from "../db/tenant-db";
import type { EventOccurrence } from "../events/catalog";
import {
  MAX_EVENT_WATCHES,
  WATCH_FIRST_CHECK_MS,
  deliverTo,
  emptyEventState,
  isIdle,
  nextExpiry,
  pollFrom,
  prune,
  watchBackoffMs,
  type DeliverOutcome,
  type EventState,
  type EventWatch,
  type PollRequest,
  type PollResult,
} from "../events/inbox";
import { EVENTS_QUEUE, type EventMessage, type EventSender } from "../events/messages";
import { withSpan } from "../observability/trace";
import { recheckEvents, type RecheckOutcome } from "../events/recovery";
import { RECONCILE_AFTER_MS, RECONCILE_RETRY_MS, reconcileImport } from "../imports/reconcile";
import { tenantKey, tenantObjectName, type Tenant, type TenantEnvelope } from "../tenant";
import { safeCode } from "../security/safe-log";
import { asService, neonServiceAuditSink, USER_STATE_ALARM } from "../audit/service";

// Step 11: per-user state in a Durable Object. One UserState per signed-in user IN their company,
// named org:<orgId>:user:<userId> by tenantObjectName(), so two users (or one user id in two
// companies) never share an object. The name always comes from the verified tenant, never from
// tool input.
//
// Every call for one name reaches the same object, and the object handles its calls one at a
// time while it reads and writes its own storage, so a read-then-write here can't be raced by a
// parallel call. That is what makes the rate limit exact: KV (a minute stale) or a module-level
// variable (one per Worker copy) could not.
//
// What lives here is small and short-lived: a draft order (until submitted, cleared or 24 hours
// untouched) and the timestamps of the last minute's write calls. Orders themselves are business
// records and live in Neon under row-level security.

/** At most this many write-tool calls per user per window (Stockroom's ask). */
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;
/**
 * Step 16: at most this many read operations per user per window: read tools, tasks/get,
 * events/list, events/poll, skills and screens (SECURITY.md, section 9). Counted separately from
 * writes, so heavy reading never blocks a change and changes never use up reads.
 */
export const READ_LIMIT = 120;
export const READ_WINDOW_MS = 60_000;
/** A draft nobody has touched for this long is cleared by the object's alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** The same line cap as create_order, so a draft can always be submitted. */
export const MAX_DRAFT_LINES = 25;
export const MAX_QUANTITY = 10_000;

export interface DraftLine {
  product: string;
  quantity: number;
}
export interface Draft {
  /** Becomes the order_ref when submitted, so a retried submit can't record the order twice. */
  draftRef: string;
  customer: string | null;
  lines: DraftLine[];
  createdAt: number;
  updatedAt: number;
}

export type WriteSlot = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number };

export type AddResult = { ok: true; draft: Draft } | { ok: false; problem: string };

/**
 * The sliding-window check, kept pure so it can be tested on its own: given the times of earlier
 * calls, may one more happen at `now`? Returns the window to store next.
 */
export function slideWindow(
  log: readonly number[],
  now: number,
  limit = WRITE_LIMIT,
  windowMs = WRITE_WINDOW_MS,
): { slot: WriteSlot; log: number[] } {
  const recent = log.filter((t) => t > now - windowMs);
  if (recent.length >= limit) {
    // The oldest call in the window is the first to leave it; that's when a slot frees up.
    const oldest = Math.min(...recent);
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    return { slot: { allowed: false, retryAfterSeconds }, log: recent };
  }
  recent.push(now);
  return { slot: { allowed: true, remaining: limit - recent.length }, log: recent };
}

/** A fresh draft reference, also a valid order_ref (letters, digits, hyphens). */
function newDraftRef(): string {
  return `DRAFT-${crypto.randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`;
}

const DRAFT_KEY = "draft";
const WRITES_KEY = "writes";
const READS_KEY = "reads";
// Step 16: the confirmations already used, nonce -> when its sealed state expires (ms). Kept until
// then, so a confirmation works exactly once and the list never grows past what is still valid.
const CONFIRMATIONS_KEY = "confirmations";
// Step 16: browser approvals for clients without a confirmation form (src/security/approvals.ts),
// approval id -> what was asked and its state. Kept until they expire (five minutes).
const APPROVALS_KEY = "approvals";
/** At most this many of one user's browser approvals may be open at once. */
export const MAX_OPEN_APPROVALS = 10;
/** After this many wrong words typed in the browser, the approval is refused for good. */
export const MAX_WRONG_WORDS = 5;

/** One browser approval, in the user's own object. Holds ids and a hash, never the arguments or a secret. */
export interface BrowserApproval {
  tool: string;
  /** The arguments hash the sealed token carries. */
  args: string;
  /** The sealed token's one-time nonce. */
  nonce: string;
  /** What will happen, as shown to the user. */
  summary: string;
  /** What the person must type. */
  word: string;
  /** When it expires (ms): the same moment as the sealed token. */
  exp: number;
  status: "pending" | "approved" | "denied" | "used";
  wrongWords: number;
}

export type ApprovalDecision = "approved" | "denied" | "wrong_word" | "not_found" | "already_decided";
export type ApprovalUse = "ok" | "pending" | "denied" | "used" | "mismatch" | "not_found";

// Step 12: the user's imports that are not reconciled yet (src/imports/reconcile.ts).
const WATCHES_KEY = "import-watches";
/** At most this many of one user's imports may be waiting for reconciliation at once. */
export const MAX_WATCHED_IMPORTS = 25;

// Step 15: events (src/events/inbox.ts). The user's subscriptions, inbox and seen-event ids in one
// key, so every change to them is one read and one write; the writes still waiting for their
// events to be confirmed (the outbox recovery watches); and whose object this is.
const EVENTS_KEY = "events";
const EVENT_WATCHES_KEY = "event-watches";
const OWNER_KEY = "owner";
/** When the database or the queue can't be reached during an event check, try again after this long. */
export const EVENT_RECHECK_RETRY_MS = 5 * 60 * 1000;

/** Who an object belongs to: the verified company and user its name was built from. */
export interface Owner {
  orgId: string;
  userId: string;
}

/** The events queue, from inside the object (the alarm re-sends events through it). */
const queueSender: EventSender = {
  async send(message: EventMessage) {
    // Step 17: a re-send from the alarm, in the object's own trace.
    await withSpan("queue.send events", { attributes: { "messaging.system": "cloudflare_queues", "messaging.destination.name": EVENTS_QUEUE } }, () =>
      env.EVENTS.send(message, { contentType: "json" }),
    );
  },
};

export interface ImportWatch {
  envelope: TenantEnvelope;
  /** When to reconcile it (or try again, if the database was unavailable last time). */
  dueAt: number;
}

export class UserState extends DurableObject<Env> {
  /** Takes one write slot if the user is under the limit. Called at the start of every write tool. */
  async takeWriteSlot(): Promise<WriteSlot> {
    const log = (await this.ctx.storage.get<number[]>(WRITES_KEY)) ?? [];
    const next = slideWindow(log, Date.now());
    await this.ctx.storage.put(WRITES_KEY, next.log);
    await this.ensureAlarm();
    return next.slot;
  }

  /**
   * Step 16: marks a confirmation's nonce as used. True the first time, false for every replay.
   * Exact, like the rate limits: the object handles one call at a time.
   */
  async consumeConfirmation(nonce: string, expiresAt: number): Promise<boolean> {
    const now = Date.now();
    const used = await this.confirmations(now);
    if (Object.hasOwn(used, nonce)) return false;
    used[nonce] = expiresAt;
    await this.ctx.storage.put(CONFIRMATIONS_KEY, used);
    await this.ensureAlarm();
    return true;
  }

  /** The used confirmations that have not expired yet. */
  private async confirmations(now: number): Promise<Record<string, number>> {
    const all = (await this.ctx.storage.get<Record<string, number>>(CONFIRMATIONS_KEY)) ?? {};
    return Object.fromEntries(Object.entries(all).filter(([, expiresAt]) => expiresAt > now));
  }

  // ---- Step 16: browser approvals ---------------------------------------------------------------
  // The object handles one call at a time, so "approve once" and "use once" are exact.

  /** The approvals that have not expired yet. */
  private async approvals(now: number): Promise<Record<string, BrowserApproval>> {
    const all = (await this.ctx.storage.get<Record<string, BrowserApproval>>(APPROVALS_KEY)) ?? {};
    return Object.fromEntries(Object.entries(all).filter(([, a]) => a.exp > now));
  }

  private async putApprovals(approvals: Record<string, BrowserApproval>): Promise<void> {
    if (Object.keys(approvals).length === 0) await this.ctx.storage.delete(APPROVALS_KEY);
    else await this.ctx.storage.put(APPROVALS_KEY, approvals);
  }

  /** Records a new pending approval. False when the user already has MAX_OPEN_APPROVALS open. */
  async createApproval(id: string, approval: Omit<BrowserApproval, "status" | "wrongWords">): Promise<boolean> {
    const approvals = await this.approvals(Date.now());
    const open = Object.values(approvals).filter((a) => a.status === "pending" || a.status === "approved").length;
    if (open >= MAX_OPEN_APPROVALS || Object.hasOwn(approvals, id)) return false;
    approvals[id] = { ...approval, status: "pending", wrongWords: 0 };
    await this.putApprovals(approvals);
    await this.ensureAlarm();
    return true;
  }

  /** What the approval page shows, or null when there is no such live approval in this object. */
  async approvalView(id: string): Promise<Pick<BrowserApproval, "tool" | "summary" | "word" | "exp" | "status"> | null> {
    const a = (await this.approvals(Date.now()))[id];
    return a === undefined ? null : { tool: a.tool, summary: a.summary, word: a.word, exp: a.exp, status: a.status };
  }

  /** The person's decision in the browser. Only a pending approval can change, and only once. */
  async decideApproval(id: string, decision: "approve" | "deny", typed: string): Promise<ApprovalDecision> {
    // The same rule as typedMatches() in src/security/confirmations.ts: case and surrounding spaces ignored.
    const matches = (text: string, word: string) => text.trim().toLowerCase() === word.trim().toLowerCase();
    const approvals = await this.approvals(Date.now());
    const a = approvals[id];
    if (a === undefined) return "not_found";
    if (a.status !== "pending") return "already_decided";
    if (decision === "deny") {
      a.status = "denied";
    } else if (!matches(typed, a.word)) {
      a.wrongWords += 1;
      if (a.wrongWords >= MAX_WRONG_WORDS) a.status = "denied";
      await this.putApprovals(approvals);
      return a.status === "denied" ? "denied" : "wrong_word";
    } else {
      a.status = "approved";
    }
    await this.putApprovals(approvals);
    return a.status === "approved" ? "approved" : "denied";
  }

  /**
   * The second tool call: goes ahead ("ok") only for an approved, unused approval whose tool,
   * arguments and nonce all match the sealed token, and marks it used in the same step.
   */
  async consumeApproval(id: string, nonce: string, tool: string, args: string): Promise<ApprovalUse> {
    const approvals = await this.approvals(Date.now());
    const a = approvals[id];
    if (a === undefined) return "not_found";
    if (a.nonce !== nonce || a.tool !== tool || a.args !== args) return "mismatch";
    if (a.status === "used") return "used";
    if (a.status === "denied") return "denied";
    if (a.status === "pending") return "pending";
    a.status = "used";
    await this.putApprovals(approvals);
    return "ok";
  }

  /** Step 16: takes one read slot if the user is under READ_LIMIT. Called before every read operation. */
  async takeReadSlot(): Promise<WriteSlot> {
    const log = (await this.ctx.storage.get<number[]>(READS_KEY)) ?? [];
    const next = slideWindow(log, Date.now(), READ_LIMIT, READ_WINDOW_MS);
    await this.ctx.storage.put(READS_KEY, next.log);
    await this.ensureAlarm();
    return next.slot;
  }

  /**
   * Step 12: registers a new import, BEFORE it is created, so that whatever fails afterwards the
   * import is reconciled at `dueAt` and can never stay unfinished. Returns false when the user
   * already has MAX_WATCHED_IMPORTS imports waiting (the caller refuses to start another).
   */
  async watchImport(importId: string, envelope: TenantEnvelope, dueAt: number = Date.now() + RECONCILE_AFTER_MS): Promise<boolean> {
    const watches = await this.watches();
    if (watches[importId] === undefined && Object.keys(watches).length >= MAX_WATCHED_IMPORTS) return false;
    watches[importId] = { envelope, dueAt };
    await this.ctx.storage.put(WATCHES_KEY, watches);
    await this.ensureAlarm();
    return true;
  }

  /** The imports still waiting for reconciliation (for tests and the alarm). */
  async watches(): Promise<Record<string, ImportWatch>> {
    return (await this.ctx.storage.get<Record<string, ImportWatch>>(WATCHES_KEY)) ?? {};
  }

  // ---- Step 15: events --------------------------------------------------------------------------

  /**
   * Records whose object this is the first time it is used for events, and refuses a caller that
   * names another company or user afterwards. The name already ties the object to one company and
   * user; this check makes a wrong routing fail loudly instead of mixing two users' events.
   */
  private async isOwner(owner: Owner): Promise<boolean> {
    const stored = await this.ctx.storage.get<Owner>(OWNER_KEY);
    if (stored === undefined) {
      await this.ctx.storage.put(OWNER_KEY, { orgId: owner.orgId, userId: owner.userId });
      return true;
    }
    return stored.orgId === owner.orgId && stored.userId === owner.userId;
  }

  async eventState(): Promise<EventState> {
    return (await this.ctx.storage.get<EventState>(EVENTS_KEY)) ?? emptyEventState();
  }

  /**
   * One event for this user, from the events queue's consumer. Stored only if the user subscribed
   * to it; a second delivery of the same eventId changes nothing. Refused ("not-subscribed", with
   * nothing stored) when the recipient is not this object's owner.
   */
  async deliverEvent(recipient: Owner, event: EventOccurrence): Promise<DeliverOutcome> {
    if (!(await this.isOwner(recipient))) {
      console.error("event refused: recipient is not this object's owner", { tenant: tenantKey(recipient, "events") });
      return "not-subscribed";
    }
    const state = await this.eventState();
    const outcome = deliverTo(state, event, Date.now());
    if (outcome === "stored") {
      await this.ctx.storage.put(EVENTS_KEY, state);
      await this.ensureAlarm();
    }
    return outcome;
  }

  /** events/poll for this user: refreshes the subscription and returns what arrived after the cursor. */
  async pollEvents(caller: Owner, request: PollRequest): Promise<PollResult | null> {
    if (!(await this.isOwner(caller))) return null;
    const state = await this.eventState();
    const result = pollFrom(state, request, Date.now());
    await this.ctx.storage.put(EVENTS_KEY, state);
    await this.ensureAlarm();
    return result;
  }

  /**
   * Registers a write's candidate events BEFORE its transaction starts, and arms the alarm, so a
   * committed event is always checked even if the Worker stops right after COMMIT. False when too
   * many writes are already waiting (the caller then records nothing).
   */
  async watchEvents(watchId: string, envelope: TenantEnvelope, eventIds: string[]): Promise<boolean> {
    const watches = await this.eventWatches();
    if (watches[watchId] === undefined && Object.keys(watches).length >= MAX_EVENT_WATCHES) return false;
    const now = Date.now();
    watches[watchId] = { envelope, eventIds, confirmed: false, firstSeen: now, dueAt: now + WATCH_FIRST_CHECK_MS, attempts: 0 };
    await this.ctx.storage.put(EVENT_WATCHES_KEY, watches);
    await this.ensureAlarm();
    return true;
  }

  /** After COMMIT: narrows the watch to the events really recorded (none: the watch is dropped). */
  async settleEventWatch(watchId: string, recorded: string[]): Promise<void> {
    const watches = await this.eventWatches();
    const watch = watches[watchId];
    if (watch === undefined) return;
    if (recorded.length === 0) delete watches[watchId];
    else watches[watchId] = { ...watch, eventIds: recorded, confirmed: true };
    await this.putEventWatches(watches);
  }

  async eventWatches(): Promise<Record<string, EventWatch>> {
    return (await this.ctx.storage.get<Record<string, EventWatch>>(EVENT_WATCHES_KEY)) ?? {};
  }

  private async putEventWatches(watches: Record<string, EventWatch>): Promise<void> {
    if (Object.keys(watches).length === 0) await this.ctx.storage.delete(EVENT_WATCHES_KEY);
    else await this.ctx.storage.put(EVENT_WATCHES_KEY, watches);
  }

  async viewDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>(DRAFT_KEY)) ?? null;
  }

  /**
   * Adds a product line (or adds to its quantity), and sets or changes the customer if given.
   * Product and customer names are checked against Neon only at submit, inside the order's
   * transaction, so the draft never holds a stale price.
   */
  async addToDraft(product: string, quantity: number, customer?: string): Promise<AddResult> {
    const now = Date.now();
    const draft: Draft = (await this.viewDraft()) ?? {
      draftRef: newDraftRef(),
      customer: null,
      lines: [],
      createdAt: now,
      updatedAt: now,
    };
    const existing = draft.lines.find((line) => line.product.toLowerCase() === product.toLowerCase());
    if (existing !== undefined) {
      if (existing.quantity + quantity > MAX_QUANTITY) {
        return { ok: false, problem: `That would make ${existing.quantity + quantity} of "${existing.product}"; one line can hold at most ${MAX_QUANTITY}.` };
      }
      existing.quantity += quantity;
    } else {
      if (draft.lines.length >= MAX_DRAFT_LINES) {
        return { ok: false, problem: `The draft already has ${MAX_DRAFT_LINES} lines, the most one order can hold. Submit it, or clear it and start again.` };
      }
      draft.lines.push({ product, quantity });
    }
    if (customer !== undefined) draft.customer = customer;
    draft.updatedAt = now;
    await this.ctx.storage.put(DRAFT_KEY, draft);
    await this.ensureAlarm();
    return { ok: true, draft };
  }

  /**
   * After draft `draftRef` was recorded as an order with `recorded` lines, removes exactly those
   * lines from the draft, in one step. A line added (or a quantity raised) while the submit was
   * running is NOT lost: it stays, in a draft with a new ref so it can be submitted as its own
   * order. Returns how many lines are left (0 when the draft is gone). Does nothing if the draft
   * is no longer `draftRef` (another submit already settled it).
   */
  async settleSubmitted(draftRef: string, recorded: readonly DraftLine[]): Promise<number> {
    const draft = await this.viewDraft();
    if (draft === null || draft.draftRef !== draftRef) return 0;
    const done = new Map<string, number>();
    for (const line of recorded) done.set(line.product.toLowerCase(), (done.get(line.product.toLowerCase()) ?? 0) + line.quantity);
    const left = draft.lines
      .map((line) => ({ product: line.product, quantity: line.quantity - (done.get(line.product.toLowerCase()) ?? 0) }))
      .filter((line) => line.quantity > 0);
    if (left.length === 0) {
      await this.ctx.storage.delete(DRAFT_KEY);
      return 0;
    }
    const now = Date.now();
    await this.ctx.storage.put(DRAFT_KEY, { ...draft, draftRef: newDraftRef(), lines: left, createdAt: now, updatedAt: now });
    await this.ensureAlarm();
    return left.length;
  }

  /**
   * Removes the draft. With `onlyRef`, only if it is still that draft; with `onlyUpdatedAt`
   * (step 16), only if it hasn't changed since the user confirmed, so a line added in between is
   * never discarded with it.
   */
  async clearDraft(onlyRef?: string, onlyUpdatedAt?: number): Promise<boolean> {
    const draft = await this.viewDraft();
    if (draft === null) return false;
    if (onlyRef !== undefined && draft.draftRef !== onlyRef) return false;
    if (onlyUpdatedAt !== undefined && draft.updatedAt !== onlyUpdatedAt) return false;
    await this.ctx.storage.delete(DRAFT_KEY);
    return true;
  }

  /**
   * Runs when the alarm fires: reconciles the user's imports that are due (step 12), clears a
   * draft left untouched for DRAFT_TTL_MS and forgets old write times. If something is still live, it sets the next alarm; if nothing is left, the
   * object's storage is emptied, so an idle user costs nothing to keep.
   */
  override async alarm(): Promise<void> {
    // Step 12 first: reconcile each import that is due. This talks to Neon, and while it waits the
    // object may handle other calls (a new write slot, a new import), so nothing read from storage
    // before this point is reused after it: every decision below re-reads storage first.
    // Errors are caught: alarm() must not throw, or the runtime would stop retrying after a few
    // tries. An import that can't be reconciled now stays, due again in RECONCILE_RETRY_MS, for as
    // long as it takes, so it finishes once the database is back.
    const outcomes = new Map<string, "done" | number>();
    for (const [importId, watch] of Object.entries(await this.watches())) {
      if (watch.dueAt > Date.now()) continue;
      const tenant = tenantKey(watch.envelope, "import", importId);
      try {
        // Step 16: run as the alarm's service identity, recorded in the company's audit log.
        const result = await asService(USER_STATE_ALARM, "alarm/reconcile_import", watch.envelope, neonServiceAuditSink, () =>
          reconcileImport(watch.envelope, importId, neonPlacements),
        );
        outcomes.set(importId, "done");
        console.log("import reconciled", { tenant, result });
      } catch (error) {
        outcomes.set(importId, Date.now() + RECONCILE_RETRY_MS);
        console.error("import reconciliation will retry", { tenant, code: safeCode(error) });
      }
    }

    // Step 15: then each write whose events are due for a check (src/events/recovery.ts): resend
    // committed events that are still unpublished, wait for a transaction that may still be running,
    // or forget the watch. Neon and the queue are outside I/O too, so the results are applied below.
    const eventOutcomes = new Map<string, RecheckOutcome | "error">();
    for (const [watchId, watch] of Object.entries(await this.eventWatches())) {
      if (watch.dueAt > Date.now()) continue;
      try {
        const outcome = await asService(USER_STATE_ALARM, "alarm/recheck_events", watch.envelope, neonServiceAuditSink, () =>
          recheckEvents(watch, neonPlacements, queueSender, Date.now()),
        );
        eventOutcomes.set(watchId, outcome);
      } catch (error) {
        eventOutcomes.set(watchId, "error");
        console.error("event check will retry", { tenant: tenantKey(watch.envelope, "events"), code: safeCode(error) });
      }
    }

    // From here on, storage only (no outside I/O), so these reads and writes can't be interleaved.
    const now = Date.now();
    const eventWatches = await this.eventWatches();
    for (const [watchId, outcome] of eventOutcomes) {
      const watch = eventWatches[watchId];
      if (watch === undefined) continue;
      if (outcome === "done") delete eventWatches[watchId];
      else if (outcome === "error") watch.dueAt = now + EVENT_RECHECK_RETRY_MS;
      else {
        watch.attempts += 1;
        watch.dueAt = now + watchBackoffMs(outcome === "waiting" ? 0 : watch.attempts);
      }
    }
    await this.putEventWatches(eventWatches);
    const events = await this.eventState();
    prune(events, now);
    if (isIdle(events)) await this.ctx.storage.delete(EVENTS_KEY);
    else await this.ctx.storage.put(EVENTS_KEY, events);
    const watches = await this.watches();
    for (const [importId, outcome] of outcomes) {
      const watch = watches[importId];
      if (watch === undefined) continue;
      if (outcome === "done") delete watches[importId];
      else watch.dueAt = outcome;
    }
    if (Object.keys(watches).length === 0) await this.ctx.storage.delete(WATCHES_KEY);
    else await this.ctx.storage.put(WATCHES_KEY, watches);

    const draft = await this.viewDraft();
    if (draft !== null && now - draft.updatedAt >= DRAFT_TTL_MS) {
      await this.ctx.storage.delete(DRAFT_KEY);
    }
    const log = ((await this.ctx.storage.get<number[]>(WRITES_KEY)) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (log.length === 0) await this.ctx.storage.delete(WRITES_KEY);
    else await this.ctx.storage.put(WRITES_KEY, log);
    const reads = ((await this.ctx.storage.get<number[]>(READS_KEY)) ?? []).filter((t) => t > now - READ_WINDOW_MS);
    if (reads.length === 0) await this.ctx.storage.delete(READS_KEY);
    else await this.ctx.storage.put(READS_KEY, reads);
    const used = await this.confirmations(now);
    if (Object.keys(used).length === 0) await this.ctx.storage.delete(CONFIRMATIONS_KEY);
    else await this.ctx.storage.put(CONFIRMATIONS_KEY, used);
    const approvals = await this.approvals(now);
    await this.putApprovals(approvals);

    if ((await this.viewDraft()) === null && log.length === 0 && reads.length === 0 && Object.keys(used).length === 0 && Object.keys(approvals).length === 0 && Object.keys(watches).length === 0 && Object.keys(eventWatches).length === 0 && isIdle(events)) {
      await this.ctx.storage.deleteAll();
      return;
    }
    await this.ensureAlarm(true);
  }

  /**
   * One alarm per object, set to the next moment something may expire: the draft's 24 hours, the
   * end of the current write window, or (step 12) the next import due for reconciliation. An
   * alarm that fires early is harmless, because alarm() checks the times again and re-arms, so this only ever moves the alarm EARLIER. `force`
   * re-arms it from inside alarm().
   */
  private async ensureAlarm(force = false): Promise<void> {
    const draft = await this.viewDraft();
    const log = (await this.ctx.storage.get<number[]>(WRITES_KEY)) ?? [];
    const times: number[] = [];
    if (draft !== null) times.push(draft.updatedAt + DRAFT_TTL_MS);
    if (log.length > 0) times.push(Math.max(...log) + WRITE_WINDOW_MS);
    const reads = (await this.ctx.storage.get<number[]>(READS_KEY)) ?? [];
    if (reads.length > 0) times.push(Math.max(...reads) + READ_WINDOW_MS);
    const used = Object.values((await this.ctx.storage.get<Record<string, number>>(CONFIRMATIONS_KEY)) ?? {});
    if (used.length > 0) times.push(Math.min(...used));
    const approvalTimes = Object.values((await this.ctx.storage.get<Record<string, BrowserApproval>>(APPROVALS_KEY)) ?? {}).map((a) => a.exp);
    if (approvalTimes.length > 0) times.push(Math.min(...approvalTimes));
    for (const watch of Object.values(await this.watches())) times.push(watch.dueAt);
    // Step 15: the next event check, and the next inbox or subscription expiry.
    for (const watch of Object.values(await this.eventWatches())) times.push(watch.dueAt);
    const expiry = nextExpiry(await this.eventState());
    if (expiry !== null) times.push(expiry);
    if (times.length === 0) return;
    const due = Math.min(...times);
    const current = force ? null : await this.ctx.storage.getAlarm();
    if (current === null || current > due) await this.ctx.storage.setAlarm(due);
  }
}

/** The signed-in user's own object. The only way the server reaches a UserState. */
export function userStateFor(tenant: Pick<Tenant, "orgId" | "userId">): DurableObjectStub<UserState> {
  // Step 16: cf types a by-name Durable Object binding (cloudflare.config.ts USER_STATE, worker
  // "learn-mcp-step-17") as DurableObjectStub<undefined>, because a name can't carry the class.
  // The binding really is this Worker's UserState, so this cast restores the type only; runtime
  // behaviour is the same as step 15. (cf's suggested alternative, `exports.UserState`, changes
  // the runtime path, so it is left for a separate change.)
  const namespace = env.USER_STATE as unknown as DurableObjectNamespace<UserState>;
  return namespace.get(namespace.idFromName(tenantObjectName(tenant)));
}
