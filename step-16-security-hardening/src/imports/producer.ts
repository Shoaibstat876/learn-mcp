import { FINISH_IF_COMPLETE_SQL, INSERT_FAILED_ROWS_SQL, INSERT_IMPORT_SQL, MARK_FAILED_SQL, MARK_QUEUED_SQL } from "../db/imports";
import { forTenant, type TenantDb } from "../db/tenant-db";
import { tenantKey, toEnvelope, type Tenant, type TenantEnvelope } from "../tenant";
import { clip, groupForSend, newImportId, toBatches, type ImportRow, type RowProblem } from "./csv";
import type { ImportMessage } from "./messages";

// Step 12: the producer side of bulk_import_orders. It runs inside the tool call and must answer
// in a second, so it only records the import and puts its batches on the queue; the consumer does
// the writing in the background.
//
//   0. the import is registered with the user's UserState object, which reconciles it two hours
//      later whatever happens next (src/imports/reconcile.ts), so it can never stay unfinished;
//   1. one transaction: the imports row (status queuing) and the rows that already failed the
//      CSV checks, settled as failed with their reasons;
//   2. every batch of up to 50 checked rows goes on the queue, each message carrying the tenant
//      envelope from the verified request, in as few sendBatch calls as the queue's byte limits
//      allow (UTF-8 bytes, 256 KB per call);
//   3. status queued. If sending failed, the import is marked failed instead and every row not
//      already settled is settled as failed, so it reaches a terminal state with every row counted.
//      If even that fails (the database is down too), reconciliation closes it later.

/** What sends messages: the ORDER_IMPORTS queue binding in the Worker, a fake in tests. */
export interface ImportSender {
  sendBatch(messages: Iterable<MessageSendRequest<ImportMessage>>): Promise<unknown>;
}

/** Registers an import for reconciliation: the user's UserState object in the Worker, a fake in tests. */
export interface ImportWatcher {
  /** False when the user already has too many imports waiting. */
  watchImport(importId: string, envelope: TenantEnvelope): Promise<boolean>;
}

/** The user has too many imports that are not reconciled yet. Nothing was created. */
export class TooManyOpenImports extends Error {}

export interface StartedImport {
  import_id: string;
  status: "queued" | "done" | "failed";
  total_rows: number;
  /** Rows put on the queue for the consumer. */
  queued_rows: number;
  /** Rows that failed the CSV checks and will not be imported. */
  rejected_rows: number;
  batches: number;
  /** Set when status is failed. */
  reason?: string;
}

export const NOT_QUEUED_REASON =
  "Not imported: the import could not be put on the background queue, and nothing more will happen to this row. Import this row again.";

async function settleFailed(db: TenantDb, orgId: string, importId: string, problems: readonly RowProblem[]): Promise<void> {
  if (problems.length === 0) return;
  await db.query(INSERT_FAILED_ROWS_SQL, [orgId, importId, problems.map((p) => p.row), problems.map((p) => clip(p.reason))]);
}

/**
 * Records the import and queues its rows. `rows` passed the CSV checks; `problems` did not.
 * Throws only before anything is queued: if the import can't be registered for reconciliation
 * (TooManyOpenImports, or the object is unreachable), or the first transaction fails.
 */
export async function startImport(
  tenant: Tenant,
  parsed: { rows: readonly ImportRow[]; problems: readonly RowProblem[]; total: number },
  sender: ImportSender,
  watcher: ImportWatcher,
): Promise<StartedImport> {
  const importId = newImportId();
  const batches = toBatches(parsed.rows);
  const base = { import_id: importId, total_rows: parsed.total, rejected_rows: parsed.problems.length, batches: batches.length };
  const envelope = toEnvelope(tenant);
  // First, so every import that exists is reconciled. (A registered import that is never created,
  // because the next step failed, is simply not found by reconciliation and forgotten.)
  if (!(await watcher.watchImport(importId, envelope))) throw new TooManyOpenImports();

  await forTenant(tenant, "write", async (db) => {
    await db.query(INSERT_IMPORT_SQL, [tenant.orgId, importId, tenant.userId, tenant.requestId, parsed.total, batches.length]);
    await settleFailed(db, tenant.orgId, importId, parsed.problems);
    // Every row failed the checks: nothing to queue, and the import is already complete.
    if (batches.length === 0) await db.query(FINISH_IF_COMPLETE_SQL, [tenant.orgId, importId]);
  });
  if (batches.length === 0) return { ...base, status: "done", queued_rows: 0 };

  const bodies = batches.map((rows): ImportMessage => ({ v: 1, envelope, importId, rows }));
  const log = { tenant: tenantKey(tenant, "import", importId), requestId: tenant.requestId };
  try {
    for (const group of groupForSend(bodies)) {
      await sender.sendBatch(group.map((body): MessageSendRequest<ImportMessage> => ({ body, contentType: "json" })));
    }
  } catch (error) {
    // Some messages may have been queued before the failure. Their consumers will find the import
    // failed and settle their rows as failed too, unless they already recorded them (then done).
    console.error("import batches could not be queued", { ...log, code: (error as Error).name });
    const unsent = parsed.rows.map((row) => ({ row: row.row, reason: NOT_QUEUED_REASON }));
    try {
      await forTenant(tenant, "write", async (db) => {
        await db.query(MARK_FAILED_SQL, [tenant.orgId, importId, NOT_QUEUED_REASON]);
        await settleFailed(db, tenant.orgId, importId, unsent);
      });
    } catch (markError) {
      // Both the queue and the database failed. The import stays "queuing" until reconciliation
      // (registered in step 0) closes it, retrying until the database is back.
      console.error("import could not be marked failed", { ...log, code: (markError as { code?: string }).code ?? (markError as Error).name });
    }
    return { ...base, status: "failed", queued_rows: 0, reason: NOT_QUEUED_REASON };
  }

  try {
    await forTenant(tenant, "write", (db) => db.query(MARK_QUEUED_SQL, [tenant.orgId, importId]));
  } catch (error) {
    // Harmless: the batches are on the queue and the consumers finish the import from "queuing".
    console.error("import could not be marked queued", { ...log, code: (error as { code?: string }).code ?? (error as Error).name });
  }
  console.log("import queued", { ...log, rows: parsed.total, batches: batches.length });
  return { ...base, status: "queued", queued_rows: parsed.rows.length };
}
