import pg from "pg";

// The Worker's only way to reach Neon. Each request opens its own connection and closes it
// before the request ends: a Worker keeps nothing between requests (step 6 adds Hyperdrive,
// which pools connections for us).

/**
 * Forces full certificate checking whatever the copied connection string says. pg 8 already
 * treats sslmode=require as verify-full, but pg 9 will weaken "require" to libpq's meaning.
 */
export function strictTls(connectionString: string): string {
  const url = new URL(connectionString);
  url.searchParams.set("sslmode", "verify-full");
  url.searchParams.delete("uselibpqcompat");
  return url.toString();
}

/** What a read-only query function needs: just `query`, so tools cannot open or end connections. */
export type ReadOnlyDb = Pick<pg.Client, "query">;

/**
 * Runs `work` on a fresh read-only connection, then always closes it.
 *
 * The rules travel with the connection itself (Postgres startup options), so they cost no extra
 * round trips to the database:
 *   default_transaction_read_only=on  Postgres refuses any write, even if a query were wrong;
 *   statement_timeout=5000            a runaway query is cancelled after 5 s instead of
 *                                     holding the request open.
 */
export async function withReadOnlyDb<T>(connectionString: string, work: (db: ReadOnlyDb) => Promise<T>): Promise<T> {
  const client = new pg.Client({
    connectionString: strictTls(connectionString),
    connectionTimeoutMillis: 10_000,
    options: "-c default_transaction_read_only=on -c statement_timeout=5000",
  });
  // Without a listener, a dropped connection is an unhandled 'error' event that crashes the
  // request. Log only the error code: messages can contain the host name.
  client.on("error", (error: Error & { code?: string }) => {
    console.error("postgres connection error", { code: error.code ?? error.name });
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}
