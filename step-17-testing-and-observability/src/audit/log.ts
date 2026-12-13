import type { McpServer } from "@modelcontextprotocol/server";
import { INSERT_AUDIT_SQL } from "../db/audit";
import { forTenant } from "../db/tenant-db";
import { SAFE_ID, tenantKey, type Tenant } from "../tenant";
import { safeCode } from "../security/safe-log";

// Step 16: the audit log (SECURITY.md, section 10). One entry per tool call and per refused
// request, kept in Neon (public.audit_log, migration 0014) under the same row-level security as
// every business table, so a company can only ever read its own trail.
//
// An entry has exactly five things: the company, the actor, the operation, the time (set by the
// database) and the outcome. It NEVER holds tool arguments, tokens, secrets, error messages or
// personal data. Outcomes come from the fixed list below, never from text a tool or error produced.

/** Every outcome an entry may record. A new reason is added here, and nowhere else. */
export const AUDIT_OUTCOMES = [
  "ok",
  "refused:scope",
  "refused:role",
  "refused:rate_limit",
  // Step 16 confirmations: asked and nothing done yet, or the confirmation was refused.
  "pending:confirmation",
  "refused:confirmation",
  "error:tool_error",
  "error:exception",
] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

/** A service identity: background work with no person behind it (SECURITY.md, section 8). */
const SERVICE_ID = /^service:[a-z0-9-]{1,48}$/;
/** A tool name or a protocol method such as tasks/get. */
const OPERATION = /^[a-z][a-z0-9_/]{0,63}$/;

/** What is written: these four columns, plus occurred_at from the database. */
export interface AuditEntry {
  readonly orgId: string;
  readonly actorId: string;
  readonly operation: string;
  readonly outcome: AuditOutcome;
}

/**
 * Builds an entry, or returns null if any part isn't the expected short code-like value. The same
 * rules as the table's CHECK constraints, checked here first, so a bad value is never sent at all.
 */
export function toAuditEntry(orgId: string, actorId: string, operation: string, outcome: AuditOutcome): AuditEntry | null {
  if (!SAFE_ID.test(orgId)) return null;
  if (!SAFE_ID.test(actorId) && !SERVICE_ID.test(actorId)) return null;
  if (!OPERATION.test(operation)) return null;
  if (!(AUDIT_OUTCOMES as readonly string[]).includes(outcome)) return null;
  return { orgId, actorId, operation, outcome };
}

/** Where entries go. Production writes to Neon; tests pass a sink that keeps them in memory. */
export type AuditSink = (tenant: Tenant, entry: AuditEntry) => Promise<void>;

/** Writes one entry in its own transaction, in the company's own database, under row-level security. */
export const neonAuditSink: AuditSink = async (tenant, entry) => {
  await forTenant(tenant, "write", (db) => db.query(INSERT_AUDIT_SQL, [entry.orgId, entry.actorId, entry.operation, entry.outcome]));
};

/**
 * Records one entry. Never throws and never changes the tool's result: if the entry can't be
 * built or written, it logs a code (never the error's message) and the call goes on.
 */
export async function recordAudit(sink: AuditSink, tenant: Tenant, operation: string, outcome: AuditOutcome, actorId = tenant.userId): Promise<void> {
  const entry = toAuditEntry(tenant.orgId, actorId, operation, outcome);
  if (entry === null) {
    console.error("audit entry refused: not a valid entry", { tenant: tenantKey(tenant, "audit"), requestId: tenant.requestId });
    return;
  }
  try {
    await sink(tenant, entry);
  } catch (error) {
    console.error("audit write failed", { tenant: tenantKey(tenant, "audit"), requestId: tenant.requestId, operation, code: safeCode(error) });
  }
}

// safeCode lives in src/security/safe-log.ts (no imports, so the database module can use it too).
export { safeCode };

/**
 * The outcome of a tool call, from its result's SHAPE and our own refusal helpers' fixed prefixes,
 * never from free text: "403 Forbidden:" (the admin role checks), "Rate limit reached:" (the
 * write and read limits), and the confirmations' "Not confirmed:"
 * (src/security/confirmations.ts). An input_required result is a confirmation being asked, and so
 * is a result starting "Approval needed:" (the browser-approval fallback's first call, issue #35).
 * Any other error result is a tool error.
 */
export function toolOutcome(result: unknown): AuditOutcome {
  const r = result as { isError?: unknown; resultType?: unknown; content?: { type?: unknown; text?: unknown }[] } | null | undefined;
  if (r?.resultType === "input_required") return "pending:confirmation";
  const first = r?.content?.[0];
  const text = first?.type === "text" && typeof first.text === "string" ? first.text : "";
  if (r?.isError !== true) return text.startsWith("Approval needed:") ? "pending:confirmation" : "ok";
  if (text.startsWith("403 Forbidden:")) return "refused:role";
  if (text.startsWith("Rate limit reached:")) return "refused:rate_limit";
  if (text.startsWith("Not confirmed:")) return "refused:confirmation";
  return "error:tool_error";
}

/**
 * Wraps a tool's callback so each call records exactly one entry: its outcome, or
 * error:exception if it threw (the exception is re-thrown unchanged, after recording).
 */
export function auditedCallback<A extends unknown[], R>(name: string, tenant: Tenant, sink: AuditSink, callback: (...args: A) => R | Promise<R>): (...args: A) => Promise<R> {
  return async (...args: A) => {
    let result: R;
    try {
      result = await callback(...args);
    } catch (error) {
      await recordAudit(sink, tenant, name, "error:exception");
      throw error;
    }
    await recordAudit(sink, tenant, name, toolOutcome(result));
    return result;
  };
}

/**
 * Makes every tool registered on this server from now on audited, including MCP Apps tools
 * (registerAppTool calls server.registerTool). Called in createServer BEFORE any tool is
 * registered. test/offline/audit.test.ts checks plain tools and MCP Apps tools, read and write,
 * record one entry each; test/offline/scopes.test.ts checks all 28 are registered on this server.
 */
export function auditToolCalls(server: McpServer, tenant: Tenant, sink: AuditSink): void {
  const register = server.registerTool.bind(server) as (name: string, config: unknown, callback: (...args: unknown[]) => unknown) => unknown;
  // The SDK's registerTool has several overloads; this wrapper only replaces the callback and
  // passes the name and config through untouched, so the loose type here is safe.
  server.registerTool = ((name: string, config: unknown, callback: (...args: unknown[]) => unknown) =>
    register(name, config, auditedCallback(name, tenant, sink, callback))) as typeof server.registerTool;
}
