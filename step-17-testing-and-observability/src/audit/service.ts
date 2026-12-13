import { INSERT_AUDIT_SQL } from "../db/audit";
import { forEnvelope, neonPlacements } from "../db/tenant-db";
import { safeCode } from "../security/safe-log";
import { tenantKey, type TenantEnvelope } from "../tenant";
import { toAuditEntry, type AuditEntry, type AuditOutcome } from "./log";

// Step 16: background work with no person behind it runs under a named service identity with the
// least scope it needs, and the audit log names that identity (SECURITY.md, section 8; book
// lesson 20.14).
//
// The UserState alarm (src/state/user-state.ts) runs with no request and no token: it reconciles a
// user's unfinished imports and re-sends events that were committed but not published. Each run is
// one of the operations its identity may do; anything else is refused and recorded as such. The
// work itself still re-checks authority as before (the import's own company, the events' current
// members), so the identity adds no rights: it names the actor and limits the operations.

export interface ServiceIdentity {
  /** The actor ID the audit log records: "service:<name>". */
  readonly id: `service:${string}`;
  /** The only operations it may run. */
  readonly may: readonly string[];
}

export const USER_STATE_ALARM: ServiceIdentity = {
  id: "service:user-state-alarm",
  may: ["alarm/reconcile_import", "alarm/recheck_events"],
};

/** Where service entries go: the company's own audit log, in its own database. */
export type ServiceAuditSink = (envelope: TenantEnvelope, entry: AuditEntry) => Promise<void>;

export const neonServiceAuditSink: ServiceAuditSink = async (envelope, entry) => {
  const placement = await neonPlacements.placementOf(envelope.orgId);
  await forEnvelope(envelope, placement, "write", (db) => db.query(INSERT_AUDIT_SQL, [entry.orgId, entry.actorId, entry.operation, entry.outcome]));
};

/** An operation outside the service's list. Nothing was run. */
export class ServiceNotAllowed extends Error {}

/** Records one service entry. Never throws: a failed write logs a code, and the work goes on. */
async function record(service: ServiceIdentity, operation: string, envelope: TenantEnvelope, sink: ServiceAuditSink, outcome: AuditOutcome): Promise<void> {
  const entry = toAuditEntry(envelope.orgId, service.id, operation, outcome);
  if (entry === null) {
    // The envelope's company may be what is wrong, so it isn't put in a key or a log.
    console.error("service audit entry refused: not a valid entry", { actor: service.id });
    return;
  }
  const log = { tenant: tenantKey(envelope, "audit"), actor: service.id, operation };
  try {
    await sink(envelope, entry);
  } catch (error) {
    console.error("service audit write failed", { ...log, code: safeCode(error) });
  }
}

/**
 * Runs `work` as `service`, for the company in `envelope`, if the operation is on the service's
 * list; records ok, error:exception (then re-throws) or refused:scope (then throws
 * ServiceNotAllowed without running the work).
 */
export async function asService<T>(service: ServiceIdentity, operation: string, envelope: TenantEnvelope, sink: ServiceAuditSink, work: () => Promise<T>): Promise<T> {
  if (!service.may.includes(operation)) {
    await record(service, operation, envelope, sink, "refused:scope");
    throw new ServiceNotAllowed();
  }
  let result: T;
  try {
    result = await work();
  } catch (error) {
    await record(service, operation, envelope, sink, "error:exception");
    throw error;
  }
  await record(service, operation, envelope, sink, "ok");
  return result;
}
