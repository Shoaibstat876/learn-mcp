import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName, type Tenant } from "../tenant";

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

export class UserState extends DurableObject<Env> {
  /** Takes one write slot if the user is under the limit. Called at the start of every write tool. */
  async takeWriteSlot(): Promise<WriteSlot> {
    const log = (await this.ctx.storage.get<number[]>(WRITES_KEY)) ?? [];
    const next = slideWindow(log, Date.now());
    await this.ctx.storage.put(WRITES_KEY, next.log);
    await this.ensureAlarm();
    return next.slot;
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

  /** Removes the draft. With `onlyRef`, only if it is still that draft. */
  async clearDraft(onlyRef?: string): Promise<boolean> {
    const draft = await this.viewDraft();
    if (draft === null) return false;
    if (onlyRef !== undefined && draft.draftRef !== onlyRef) return false;
    await this.ctx.storage.delete(DRAFT_KEY);
    return true;
  }

  /**
   * Runs when the alarm fires: clears a draft left untouched for DRAFT_TTL_MS and forgets old
   * write times. If something is still live, it sets the next alarm; if nothing is left, the
   * object's storage is emptied, so an idle user costs nothing to keep.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const draft = await this.viewDraft();
    if (draft !== null && now - draft.updatedAt >= DRAFT_TTL_MS) {
      await this.ctx.storage.delete(DRAFT_KEY);
    }
    const log = ((await this.ctx.storage.get<number[]>(WRITES_KEY)) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (log.length === 0) await this.ctx.storage.delete(WRITES_KEY);
    else await this.ctx.storage.put(WRITES_KEY, log);

    if ((await this.viewDraft()) === null && log.length === 0) {
      await this.ctx.storage.deleteAll();
      return;
    }
    await this.ensureAlarm(true);
  }

  /**
   * One alarm per object, set to the next moment something may expire: the draft's 24 hours, or
   * the end of the current write window. An alarm that fires early is harmless, because alarm()
   * checks the times again and re-arms, so this only ever moves the alarm EARLIER. `force`
   * re-arms it from inside alarm().
   */
  private async ensureAlarm(force = false): Promise<void> {
    const draft = await this.viewDraft();
    const log = (await this.ctx.storage.get<number[]>(WRITES_KEY)) ?? [];
    const times: number[] = [];
    if (draft !== null) times.push(draft.updatedAt + DRAFT_TTL_MS);
    if (log.length > 0) times.push(Math.max(...log) + WRITE_WINDOW_MS);
    if (times.length === 0) return;
    const due = Math.min(...times);
    const current = force ? null : await this.ctx.storage.getAlarm();
    if (current === null || current > due) await this.ctx.storage.setAlarm(due);
  }
}

/** The signed-in user's own object. The only way the server reaches a UserState. */
export function userStateFor(tenant: Pick<Tenant, "orgId" | "userId">): DurableObjectStub<UserState> {
  const namespace = env.USER_STATE;
  return namespace.get(namespace.idFromName(tenantObjectName(tenant)));
}
