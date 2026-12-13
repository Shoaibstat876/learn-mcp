// Step 17: the tenant database's client settings, in a module with no imports so Node tests can use it
// (test-node/db-timeouts.test.ts). src/db/tenant-db.ts is the only user.

/**
 * Step 17 (decision D5): how long to wait for a connection before giving up with a recoverable
 * error. Without it a connection that never completes had no bound but the platform's own.
 * Statements already have a stricter limit, set on the connector role itself in migration 0005
 * (statement_timeout 5s, idle_in_transaction_session_timeout 15s) and pinned by
 * test/sales-tools.test.ts, so no statement timeout is set here: 30s would loosen it.
 */
export const CONNECT_TIMEOUT_MS = 10_000;

/** The client settings for one tenant transaction (tenant-db.ts; tested in test-node/db-timeouts.test.ts). */
export function clientOptions(connectionString: string): { connectionString: string; connectionTimeoutMillis: number } {
  return { connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS };
}
