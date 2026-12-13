import type { MembershipLookup } from "../auth/config";
import { safeCode } from "../audit/log";
import {
  FINISH_IF_COMPLETE_SQL,
  INSERT_DONE_ROW_SQL,
  INSERT_FAILED_ROWS_SQL,
  LOCK_IMPORT_SQL,
  MARK_REFUSED_SQL,
  SETTLED_ROWS_SQL,
} from "../db/imports";
import { forEnvelope, type TenantDb } from "../db/tenant-db";
import type { EventSender } from "../events/messages";
import { EventsNotReady, armEvents, planEvents, publishAfterCommit, readEventSettings, recordThresholds, type EventWatcher } from "../events/outbox";
import { eventSender, eventWatcherFor } from "../events/runtime";
import { tenantKey, type Placement, type PlacementLookup } from "../tenant";
import { OrderProblem, recordOrder } from "../tools/create-order";
import { clip, orderRefFor, type ImportRow, type RowProblem } from "./csv";
import { ImportMessageSchema, type ImportMessage } from "./messages";

// Step 12: the queue consumers, in the same Worker that serves /mcp (src/index.ts routes each
// batch here by queue name). Delivery is AT LEAST ONCE: any message may arrive again, after a
// retry, a crash or a duplicate delivery, so every step below is safe to repeat.
//
// For each message of the order-imports queue:
//   1. Parse it with the message schema. Malformed: acknowledge and log, never retry (it would
//      fail the same way every time) and never trust it.
//   2. Read the company's placement (which database).
//   3. One transaction in that company's database, under row-level security:
//      - lock the import row (FOR UPDATE), so batches of one import settle one at a time;
//      - the import must exist in this company and have been started by the envelope's user,
//        or nothing is written (a forged or misrouted message);
//      - a terminal import (refused, failed) only settles this message's rows as failed;
//      - THEN read the user's CURRENT role in D1, after the lock is held (waiting for the lock
//        can take seconds) and right before the writes. The envelope says who started the import,
//        not that they still may. Not an admin any more: the import becomes refused, with a
//        reason, and this message's rows fail; later messages of the import fail their rows too;
//      - otherwise every row not already settled records its order (one savepoint per row) and
//        is settled done in the same transaction, or settled failed with the reason;
//      - when every row is settled, the import becomes done.
//   4. Acknowledge the message, or ask for a retry with a growing delay when the database or D1
//      could not answer. After the queue's max_retries the message goes to the dead-letter queue.
//
// Idempotency: import_rows' primary key (company, import, row) plus the order's unique order_ref.
// A redelivered message finds its rows settled and writes nothing; an order and its "done" row
// commit together or not at all.
//
// The one race that remains (it cannot be closed): the role lives in D1 and the orders in Neon,
// two databases with no shared transaction. A removal or demotion that lands in D1 after the role
// was read and before this transaction commits (a few milliseconds to a few seconds for 50 rows)
// does not stop that one batch; it stops every batch after it. The check is as late as it can be.

export interface ConsumerDeps {
  memberships: MembershipLookup;
  placements: PlacementLookup;
  /**
   * Step 15: where a batch's sales.threshold_reached events are watched and published. Defaults to
   * the importing user's UserState and the EVENTS queue; tests may pass their own.
   */
  events?: { sender: EventSender; watcherFor(envelope: ImportMessage["envelope"]): EventWatcher };
}

const realImportEvents: NonNullable<ConsumerDeps["events"]> = { sender: eventSender, watcherFor: eventWatcherFor };

/** What to do with one message once it has been handled. */
export type Outcome = { ack: true; note: string } | { ack: false; note: string };

const acked = (note: string): Outcome => ({ ack: true, note });
const retry = (note: string): Outcome => ({ ack: false, note });

export const ROLE_GONE_REASON = "Stopped: the user who started this import is no longer a member of the company, so the remaining rows were not imported.";
export const ROLE_DEMOTED_REASON = "Stopped: the user who started this import is no longer a company admin (only admins can import orders), so the remaining rows were not imported.";
export const DEAD_LETTER_REASON =
  "Not imported: this row's batch still failed after several attempts (the database may have been unavailable). Import this row again later.";

/** Retry delay: 10 s, 20 s, 40 s ... up to 5 minutes, so a struggling database gets room. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(300, 10 * 2 ** Math.max(0, attempts - 1));
}

/** Log fields: the company first (org:<orgId>:import:<id>), never row contents or error text. */
function logFields(message: Pick<ImportMessage, "envelope" | "importId">) {
  return { tenant: tenantKey(message.envelope, "import", message.importId), requestId: message.envelope.requestId };
}

/**
 * A short code for an error, safe to log: its own code or name, but only if it looks like a code.
 * Step 16: never the message, which can carry SQL, a hostname or a value from the data.
 */
function errorCode(error: unknown): string {
  return safeCode(error);
}

async function settleFailed(db: TenantDb, orgId: string, importId: string, problems: readonly RowProblem[]): Promise<void> {
  if (problems.length === 0) return;
  await db.query(INSERT_FAILED_ROWS_SQL, [orgId, importId, problems.map((p) => p.row), problems.map((p) => clip(p.reason))]);
}

type LockedImport = { created_by: string; status: "queuing" | "queued" | "done" | "refused" | "failed"; total_rows: number };

/**
 * Locks the import and checks the message against it. Returns null, after logging, when the
 * message must not touch it: no such import in the envelope's company, or another user's import.
 */
async function lockImport(db: TenantDb, message: ImportMessage): Promise<LockedImport | null> {
  const found = (await db.query<LockedImport>(LOCK_IMPORT_SQL, [message.envelope.orgId, message.importId])).rows[0];
  if (found === undefined) {
    // Row-level security already limits the lookup to the envelope's company, so an import of
    // another company is "not found" here, exactly like one that never existed.
    console.error("import message refused: no such import in its company", logFields(message));
    return null;
  }
  if (found.created_by !== message.envelope.userId) {
    console.error("import message refused: its envelope's user did not start this import", logFields(message));
    return null;
  }
  return found;
}

/** Records the rows that are not settled yet, each in its own savepoint. Database errors throw. */
async function recordRows(db: TenantDb, message: ImportMessage, rows: readonly ImportRow[]): Promise<void> {
  const { orgId } = message.envelope;
  const failed: RowProblem[] = [];
  for (const row of rows) {
    const orderRef = orderRefFor(message.importId, row);
    await db.query("SAVEPOINT import_row");
    try {
      await recordOrder(db, orgId, { order_ref: orderRef, customer: row.customer, items: [{ product: row.product, quantity: row.quantity }] }, row.order_date);
      await db.query(INSERT_DONE_ROW_SQL, [orgId, message.importId, row.row, orderRef]);
      await db.query("RELEASE SAVEPOINT import_row");
    } catch (error) {
      // A problem with the row itself (unknown customer or product, reference already used):
      // undo just this row and record why. Anything else (the database) fails the whole message.
      if (!(error instanceof OrderProblem)) throw error;
      await db.query("ROLLBACK TO SAVEPOINT import_row");
      failed.push({ row: row.row, reason: `Not imported: ${error.message}` });
    }
  }
  await settleFailed(db, orgId, message.importId, failed);
}

/** Handles one message of the order-imports queue. Never throws: it says ack or retry. */
export async function handleImportMessage(body: unknown, deps: ConsumerDeps): Promise<Outcome> {
  const parsed = ImportMessageSchema.safeParse(body);
  if (!parsed.success) {
    console.error("import message refused: malformed", { issues: parsed.error.issues.length });
    return acked("malformed");
  }
  const message = parsed.data;
  const { orgId, userId } = message.envelope;

  let placement: Placement;
  try {
    placement = await deps.placements.placementOf(orgId);
  } catch (error) {
    console.error("import message will retry: company lookup failed", { ...logFields(message), code: errorCode(error) });
    return retry("lookup-failed");
  }

  // Step 15: imported orders count toward the monthly threshold (plan decision 4), so the months
  // this batch touches are planned and watched BEFORE its transaction, exactly as create_order does.
  // Imports emit no order.created (up to 100 per message would flood a client).
  const events = deps.events ?? realImportEvents;
  const watcher = events.watcherFor(message.envelope);
  const plan = planEvents(message.rows.map((row) => row.order_date.slice(0, 7)), false);
  try {
    await armEvents(message.envelope, plan, watcher);
  } catch (error) {
    if (!(error instanceof EventsNotReady)) throw error;
    console.error("import message will retry: events not ready", logFields(message));
    return retry("events-not-ready");
  }
  let recordedEvents: string[] = [];

  try {
    const outcome = await forEnvelope(message.envelope, placement, "write", async (db) => {
      const found = await lockImport(db, message);
      if (found === null) return acked("refused-envelope");
      const rowNumbers = message.rows.map((row) => row.row);

      if (found.status === "refused" || found.status === "failed") {
        const why = found.status === "refused" ? "Not imported: the import was stopped before this row." : "Not imported: the import failed before this row.";
        await settleFailed(db, orgId, message.importId, rowNumbers.map((row) => ({ row, reason: why })));
        return acked(`import-${found.status}`);
      }
      if (found.status === "done") return acked("import-done");

      // The user's role in the company right now, from D1, with the import's lock already held.
      let role: Awaited<ReturnType<MembershipLookup["roleIn"]>>;
      try {
        role = await deps.memberships.roleIn(userId, orgId);
      } catch (error) {
        throw new RoleLookupFailed(errorCode(error));
      }
      if (role !== "admin") {
        const reason = role === null ? ROLE_GONE_REASON : ROLE_DEMOTED_REASON;
        await db.query(MARK_REFUSED_SQL, [orgId, message.importId, reason]);
        await settleFailed(db, orgId, message.importId, rowNumbers.map((row) => ({ row, reason })));
        console.log("import refused at run time", { ...logFields(message), role: role ?? "none" });
        return acked("refused-role");
      }

      const settled = new Set((await db.query<{ row_number: number }>(SETTLED_ROWS_SQL, [orgId, message.importId, rowNumbers])).rows.map((r) => r.row_number));
      const pending = message.rows.filter((row) => !settled.has(row.row));
      await recordRows(db, message, pending);
      await db.query(FINISH_IF_COMPLETE_SQL, [orgId, message.importId]);
      // Step 15: in the same transaction as the orders, so a month crossed by this batch is
      // recorded once, and a rolled-back batch records nothing.
      if (pending.length > 0) recordedEvents = await recordThresholds(db, message.envelope, plan, await readEventSettings(db, orgId));
      return acked(pending.length === 0 ? "duplicate" : "recorded");
    });
    await publishAfterCommit(message.envelope, plan, recordedEvents, events.sender, watcher);
    return outcome;
  } catch (error) {
    // The transaction was rolled back: nothing of this message was written. Try it again later.
    if (error instanceof RoleLookupFailed) {
      console.error("import message will retry: role lookup failed", { ...logFields(message), code: error.code });
      return retry("lookup-failed");
    }
    console.error("import message will retry: database error", { ...logFields(message), code: errorCode(error) });
    return retry("database-failed");
  }
}

/** D1 could not say whether the user may still import: never assume they may. */
/** Step 16: carries only a safe code (errorCode), in its own field; its message is fixed text. */
class RoleLookupFailed extends Error {
  constructor(readonly code: string) {
    super("role lookup failed");
  }
}

/**
 * Handles one message from the dead-letter queue: its batch ran out of retries. Its rows that are
 * not settled yet are settled as failed (a done row is never touched), so the import still ends.
 * It records no orders, so it needs no role check; it does check the envelope against the import.
 */
export async function handleDeadLetter(body: unknown, deps: Pick<ConsumerDeps, "placements">): Promise<Outcome> {
  const parsed = ImportMessageSchema.safeParse(body);
  if (!parsed.success) {
    console.error("dead letter refused: malformed", { issues: parsed.error.issues.length });
    return acked("malformed");
  }
  const message = parsed.data;
  try {
    const placement = await deps.placements.placementOf(message.envelope.orgId);
    return await forEnvelope(message.envelope, placement, "write", async (db) => {
      const found = await lockImport(db, message);
      if (found === null) return acked("refused-envelope");
      await settleFailed(db, message.envelope.orgId, message.importId, message.rows.map((row) => ({ row: row.row, reason: DEAD_LETTER_REASON })));
      await db.query(FINISH_IF_COMPLETE_SQL, [message.envelope.orgId, message.importId]);
      console.log("dead letter settled", logFields(message));
      return acked("dead-letter-settled");
    });
  } catch (error) {
    console.error("dead letter will retry: database error", { ...logFields(message), code: errorCode(error) });
    return retry("database-failed");
  }
}

/**
 * Runs a batch one message at a time (they often belong to the same import, which is locked per
 * message anyway) and acknowledges or retries EACH message explicitly, so one failing message
 * never makes the queue redeliver the others.
 */
export async function consumeBatch(
  batch: MessageBatch<unknown>,
  handle: (body: unknown, message: Message<unknown>) => Promise<Outcome>,
): Promise<void> {
  for (const message of batch.messages) {
    // Step 17: the message itself is passed on too (attempts, for the queue log line); existing handlers ignore it.
    const outcome = await handle(message.body, message);
    if (outcome.ack) message.ack();
    else message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
  }
}
