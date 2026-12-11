import { FINISH_IF_COMPLETE_SQL, LOCK_IMPORT_SQL, MARK_FAILED_SQL, SETTLE_UNSETTLED_SQL } from "../db/imports";
import { forEnvelope } from "../db/tenant-db";
import type { PlacementLookup, TenantEnvelope } from "../tenant";

// Step 12: reconciliation, so no import stays unfinished forever.
//
// Two rare failures could otherwise leave an import open for good:
//   - the queue AND the database fail inside bulk_import_orders, so it stays "queuing" with some
//     or none of its batches queued;
//   - a batch runs out of retries on the dead-letter queue too (the database was down for longer
//     than all its retries), so its rows are never settled and the import stays "queued".
//
// Every import is registered, before it is created, with its user's UserState Durable Object
// (step 11's object, src/state/user-state.ts), which sets an alarm for RECONCILE_AFTER_MS later.
// When the alarm fires it calls reconcileImport. If the database still can't be reached, the
// object re-arms the alarm and tries again later, for as long as it takes: the import finishes
// once the database is back. Nothing new is needed: no cron, no extra queue, no new service.
//
// What reconciliation does, in one transaction, under the import's lock:
//   - a terminal import (done, refused, failed) is left as it is;
//   - an import whose rows are all settled becomes done;
//   - otherwise every unsettled row is settled as failed with RECONCILE_REASON, and the import
//     becomes failed. Done rows stay done: those orders were recorded.
// Because the import is then terminal, a message that still arrives later writes nothing (the
// consumer checks the status under the same lock), so a row is never recorded after it was
// reported failed, and re-importing exactly the failed rows can never duplicate an order.
//
// It records no orders, so it needs no role check; it does check the envelope against the import.

/**
 * How long after it starts an import is reconciled. A message's whole life is far shorter: on the
 * main queue 4 attempts with retry delays of 10, 20 and 40 s; on the dead-letter queue 11 attempts
 * with delays up to 5 minutes (about 31 minutes in all), plus batching. Two hours leaves a wide
 * margin, so reconciliation only ever closes imports that really stopped.
 */
export const RECONCILE_AFTER_MS = 2 * 60 * 60 * 1000;
/** When the database can't be reached at reconciliation time, try again after this long. */
export const RECONCILE_RETRY_MS = 15 * 60 * 1000;

export const RECONCILE_REASON =
  "Not imported: this row was never processed (the queue or the database was unavailable for too long), and the import was closed. " +
  "Rows marked done were recorded. Import only the failed rows again.";

export type ReconcileResult = "already-finished" | "completed" | "closed-incomplete" | "not-found";

/** Reconciles one import. Throws if the database can't be reached (the caller tries again later). */
export async function reconcileImport(envelope: TenantEnvelope, importId: string, placements: PlacementLookup): Promise<ReconcileResult> {
  const placement = await placements.placementOf(envelope.orgId);
  return forEnvelope(envelope, placement, "write", async (db) => {
    const found = (await db.query<{ created_by: string; status: string }>(LOCK_IMPORT_SQL, [envelope.orgId, importId])).rows[0];
    // No such import (bulk_import_orders failed before creating it), or not this user's.
    if (found === undefined || found.created_by !== envelope.userId) return "not-found";
    if (found.status === "done" || found.status === "refused" || found.status === "failed") return "already-finished";
    if (((await db.query(FINISH_IF_COMPLETE_SQL, [envelope.orgId, importId])).rowCount ?? 0) > 0) return "completed";
    await db.query(SETTLE_UNSETTLED_SQL, [envelope.orgId, importId, RECONCILE_REASON]);
    await db.query(MARK_FAILED_SQL, [envelope.orgId, importId, RECONCILE_REASON.slice(0, 300)]);
    return "closed-incomplete";
  });
}
