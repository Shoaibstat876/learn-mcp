import { env } from "cloudflare:workers";
import pg from "pg";
import type { Tenant } from "../tenant";

// The Worker's ONLY way to reach Neon (book lesson 19.9). Every tool goes through forTenant.
//
// The connection comes from the Hyperdrive binding, which pools connections to Neon and signs in
// as the connector role (no BYPASSRLS, cannot change the schema). The Worker holds no connection
// string of its own. Locally, the binding's string comes from a git-ignored file instead.
//
// One tool call = one transaction:
//   BEGIN [READ ONLY]
//   SELECT set_config('app.tenant_id', $1, true)   -- the company from the verified token
//   ...the tool's queries...                         -- row-level security filters every one
//   COMMIT
// `true` makes the setting local to this transaction, so when Hyperdrive hands the same pooled
// connection to another company's request, nothing of this company is still set.

/** What a tool's work may do: run queries. It cannot open, end or commit the transaction. */
export type TenantDb = Pick<pg.Client, "query">;

export type Access = "read" | "write";

export async function forTenant<T>(tenant: Tenant, access: Access, work: (db: TenantDb) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
  // Without a listener, a dropped connection is an unhandled 'error' event. Log the code only.
  client.on("error", (error: Error & { code?: string }) => {
    console.error("postgres connection error", { code: error.code ?? error.name });
  });
  await client.connect();
  try {
    // Read-only tools run in a READ ONLY transaction: Postgres refuses a write even if a query
    // were wrong. Only create_order asks for "write".
    await client.query(access === "read" ? "BEGIN READ ONLY" : "BEGIN");
    // The company is a bound parameter, never pasted into SQL, and only ever from the token.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.orgId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * The tool result when the database cannot answer. It is recoverable (try again) and says
 * nothing about the host, the SQL, the rows or the error text, which could leak details.
 */
export function databaseUnavailable(error: unknown) {
  console.error("sales query failed", { code: (error as { code?: string }).code ?? (error as Error).name });
  return {
    content: [{ type: "text" as const, text: "The sales database could not answer just now. Try the same request again in a moment." }],
    isError: true,
  };
}
