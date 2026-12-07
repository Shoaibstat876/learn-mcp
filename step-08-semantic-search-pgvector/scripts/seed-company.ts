// Copies the demo company's sample sales into ONE real company, so a signed-in account sees data.
//
//   npm run seed:live -- <orgId> --confirm               shared tier (the default)
//   npm run seed:live -- <orgId> --dedicated --confirm   dedicated tier: its own database
//
// <orgId> is the company id from the sign-in database (D1 table "organization", column "id").
// Everything is copied in one transaction per database, keeping the demo's ids: every key includes
// org_id, so the same ids under another company never clash. A company that already has sales data
// is left untouched. Connection strings are read from git-ignored files and never printed.
//
// --dedicated puts the company on the enterprise tier: its sales go into the dedicated database,
// and a row in the SHARED database's tenants table tells the tenant router to send it there. Its
// data never enters the shared database.
//
// Row-level security: this copies one company's rows into another in one statement, which no
// single app.tenant_id could allow. It runs as the branch's owner role, which on Neon has
// BYPASSRLS (test/connector-role.test.ts records that), so the policies do not apply to it. That
// is exactly why the Worker never uses the owner role: it connects only as app_connector.

import pg from "pg";
import { COPY_STATEMENTS, DEMO_ORG } from "./seed-sql.ts";
import { safeMessage, tenantDatabases, verifyBranch, type TenantDatabase } from "./targets.ts";

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

async function withOwner<T>(database: TenantDatabase, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: database.connectionString, connectionTimeoutMillis: 15_000 });
  client.on("error", (error: Error & { code?: string }) => console.error(`connection error: ${error.code ?? error.name}`));
  await client.connect();
  try {
    const timelineHint = await verifyBranch(client, "live");
    console.log(`target: live  database: ${database.label}  endpoint: ${database.endpointHint}  timeline: ${timelineHint}`);
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

async function orderCount(client: pg.Client, orgId: string): Promise<number> {
  return (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [orgId])).rows[0]?.n ?? 0;
}

async function copyDemo(client: pg.Client, orgId: string): Promise<void> {
  for (const [table, sql] of COPY_STATEMENTS) {
    const result = await client.query(sql, [orgId]);
    console.log(`  ${table}: ${result.rowCount} rows`);
  }
}

async function main(): Promise<void> {
  const [targetArg, orgId, ...rest] = process.argv.slice(2);
  if (targetArg !== "live" || orgId === undefined) {
    throw new Error("Usage: node scripts/seed-company.ts live <orgId> [--dedicated] --confirm");
  }
  if (!SAFE_ID.test(orgId) || orgId === DEMO_ORG) throw new Error("The company id must be a real company's id (letters, digits, _ or -).");
  if (!rest.includes("--confirm")) throw new Error("Refusing to change the live branch without --confirm.");
  const dedicated = rest.includes("--dedicated");
  const [shared, enterprise] = tenantDatabases("live");
  if (shared === undefined || enterprise === undefined) throw new Error("Both tenant databases must be configured.");

  // The shared database decides the tier: read the company's current placement and data there.
  const state = await withOwner(shared, async (client) => ({
    tier: (await client.query<{ tier: string }>("SELECT tier FROM public.tenants WHERE org_id = $1", [orgId])).rows[0]?.tier ?? "shared",
    sharedOrders: await orderCount(client, orgId),
  }));

  if (!dedicated) {
    if (state.tier !== "shared") throw new Error("This company is on the dedicated tier. Nothing was copied.");
    if (state.sharedOrders > 0) return console.log("This company already has sales data. Nothing was copied.");
    await withOwner(shared, (client) => copyDemo(client, orgId));
    return console.log("Done: the company (shared tier) now has its own copy of the sample sales.");
  }

  if (state.sharedOrders > 0) throw new Error("This company already has data in the shared database. Moving a company between tiers is not automated.");
  await withOwner(enterprise, async (client) => {
    if ((await orderCount(client, orgId)) > 0) return console.log("  the dedicated database already has this company's sales");
    await copyDemo(client, orgId);
  });
  await withOwner(shared, (client) =>
    client.query(
      "INSERT INTO public.tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE') ON CONFLICT (org_id) DO NOTHING",
      [orgId],
    ),
  );
  console.log("Done: the company is on the dedicated tier, with its sales only in its own database.");
}

main().catch((error: unknown) => {
  console.error(`seed: ${safeMessage(error)}`);
  process.exitCode = 1;
});
