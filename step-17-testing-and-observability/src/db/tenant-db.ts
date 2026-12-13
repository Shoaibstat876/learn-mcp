import { env } from "cloudflare:workers";
import pg from "pg";
import { SHARED_PLACEMENT, type DatabaseBinding, type Placement, type PlacementLookup, type Tenant } from "../tenant";
import { PLACEMENT_SQL } from "./settings";
import { safeCode } from "../security/safe-log";
import { withSpan } from "../observability/trace";
import { clientOptions } from "./timeouts";

// The tenant router (step 07): the Worker's ONLY way to reach Neon. Every tool goes through
// forTenant, which picks the database from the tenant context and never from tool input:
//   shared tier     -> HYPERDRIVE            (shared tables, row-level security)
//   dedicated tier  -> HYPERDRIVE_ENTERPRISE (the company's own Neon database, the same migrations
//                                             and the same row-level security)
// Tools never know which one they got: they receive a TenantDb and run the same SQL.
//
// Each Hyperdrive binding pools connections and signs in as the connector role (no BYPASSRLS,
// cannot change the schema). The Worker holds no connection string. Locally the bindings' strings
// come from git-ignored files instead (scripts/dev.ts, vitest.config.ts).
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

/** The closed map from a binding name to the binding itself. Nothing else can be reached. */
function connectionStringFor(database: DatabaseBinding): string {
  switch (database) {
    case "HYPERDRIVE":
      return env.HYPERDRIVE.connectionString;
    case "HYPERDRIVE_ENTERPRISE":
      return env.HYPERDRIVE_ENTERPRISE.connectionString;
  }
}

/**
 * Step 17: each transaction is one span (OBSERVABILITY.md): which binding, read or write, and the
 * company. Never the SQL, its parameters or its rows.
 */
function inTransaction<T>(database: DatabaseBinding, orgId: string, access: Access, work: (db: TenantDb) => Promise<T>): Promise<T> {
  return withSpan(
    "db.transaction",
    { attributes: { "db.system": "postgresql", "db.binding": database, "db.access": access, "tenant.org_id": orgId } },
    () => runTransaction(database, orgId, access, work),
  );
}

async function runTransaction<T>(
  database: DatabaseBinding,
  orgId: string,
  access: Access,
  work: (db: TenantDb) => Promise<T>,
): Promise<T> {
  const client = new pg.Client(clientOptions(connectionStringFor(database)));
  // Without a listener, a dropped connection is an unhandled 'error' event. Log the code only.
  // Step 17: once this code has asked the client to close, the Workers socket's read loop reports
  // "This socket has been closed" as an error (pg-cloudflare 1.4.1). That is the close itself, not
  // a failure, and logging it once per transaction buried real connection errors in the logs.
  // Anything raised before the close is still logged.
  let closing = false;
  client.on("error", (error: Error & { code?: string }) => {
    if (closing) return;
    console.error("postgres connection error", { code: safeCode(error) });
  });
  await client.connect();
  try {
    // Read-only tools run in a READ ONLY transaction: Postgres refuses a write even if a query
    // were wrong. Only tools that must write ask for "write".
    await client.query(access === "read" ? "BEGIN READ ONLY" : "BEGIN");
    // The company is a bound parameter, never pasted into SQL, and only ever from the token.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}

/** Runs a tool's queries in the caller's company, in the database its tier says. */
export function forTenant<T>(tenant: Tenant, access: Access, work: (db: TenantDb) => Promise<T>): Promise<T> {
  return inTransaction(tenant.database, tenant.orgId, access, work);
}

/**
 * Step 12: background work (a queue consumer) has no request and no token, only the tenant
 * envelope it was sent with. It runs in the envelope's company, in the database that company's
 * placement names, read fresh by the consumer: the same transaction shape as forTenant, so
 * row-level security applies exactly as it does to a tool. The caller re-checks the user's role
 * before it writes; this function only routes.
 */
export function forEnvelope<T>(
  envelope: Pick<Tenant, "orgId">,
  placement: Placement,
  access: Access,
  work: (db: TenantDb) => Promise<T>,
): Promise<T> {
  return inTransaction(placement.database, envelope.orgId, access, work);
}

/**
 * Reads a company's placement from the shared database's tenants table, under row-level security
 * with the company set, so a request can only ever read its own row. No row means shared tier.
 * A row that names anything outside the closed list fails the request instead of guessing.
 */
export const neonPlacements: PlacementLookup = {
  async placementOf(orgId: string): Promise<Placement> {
    const rows = await inTransaction("HYPERDRIVE", orgId, "read", async (db) =>
      (await db.query<{ tier: string; db_binding: string }>(PLACEMENT_SQL, [orgId])).rows,
    );
    const row = rows[0];
    if (row === undefined) return SHARED_PLACEMENT;
    if (row.tier === "shared" && row.db_binding === "HYPERDRIVE") return SHARED_PLACEMENT;
    if (row.tier === "dedicated" && row.db_binding === "HYPERDRIVE_ENTERPRISE") {
      return { tier: "dedicated", database: "HYPERDRIVE_ENTERPRISE" };
    }
    throw new Error("tenants row names an unknown tier or database binding");
  },
};

/**
 * The tool result when the database cannot answer. It is recoverable (try again) and says
 * nothing about the host, the SQL, the rows or the error text, which could leak details.
 */
/** Step 17: exported so the tool-call log can tell a database failure from other tool errors. */
export const DATABASE_UNAVAILABLE_TEXT = "The sales database could not answer just now. Try the same request again in a moment.";

export function databaseUnavailable(error: unknown) {
  console.error("sales query failed", { code: safeCode(error) });
  return {
    content: [{ type: "text" as const, text: DATABASE_UNAVAILABLE_TEXT }],
    isError: true,
  };
}
