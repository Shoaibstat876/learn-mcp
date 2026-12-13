// Runs once, in Node.js, before the tests: resets EVERY tenant database on the step-17-test Neon
// branch (the shared one and the dedicated one) and applies the migrations with the real runner,
// so every run starts from the same known databases.
//
// This DROPS tables, so it checks the target before touching anything, for each database:
//   1. tenantDatabases("test") refuses if .env.test shares a Neon endpoint with .env.live, or if
//      its dedicated database is not on the same branch as its shared one;
//   2. verifyBranch refuses unless the database reports the recorded step-17-test timeline id
//      (the full id recorded in .env.test);
//   3. it refuses a database holding any table this step did not create.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import pg from "pg";
import { tenantDatabases, verifyBranch, type TenantDatabase } from "../scripts/targets.ts";

const OURS = new Set([
  "public.categories", "public.customers", "public.products", "public.orders", "public.order_items",
  "public.tenants", "public.company_settings", "public.policy_documents", "public.policy_passages", "public.company_playbooks",
  "public.imports", "public.import_rows", "public.reports", "public.event_outbox", "public.audit_log", "public.schema_migrations", "staging.flat_sales", "staging.sales_lines_1nf", "staging.orders_2nf",
  "staging.products_2nf", "staging.order_lines_2nf",
]);

async function withVerifiedOwner(database: TenantDatabase, work: (client: pg.Client) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: database.connectionString, connectionTimeoutMillis: 15_000 });
  client.on("error", () => {});
  await client.connect();
  try {
    await verifyBranch(client, "test");
    await work(client);
  } finally {
    await client.end();
  }
}

export default async function setup(): Promise<void> {
  const databases = tenantDatabases("test");
  for (const database of databases) {
    await withVerifiedOwner(database, async (client) => {
      const { rows } = await client.query<{ t: string }>(
        "SELECT table_schema || '.' || table_name AS t FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')",
      );
      const foreign = rows.map((row) => row.t).filter((t) => !OURS.has(t));
      if (foreign.length > 0) {
        throw new Error(`Refusing to reset the ${database.label} test database (${database.endpointHint}): it holds ${foreign.length} table(s) this step did not create.`);
      }
      await client.query("DROP SCHEMA IF EXISTS staging CASCADE");
      await client.query(
        "DROP TABLE IF EXISTS public.audit_log, public.event_outbox, public.reports, public.import_rows, public.imports, public.company_playbooks, public.policy_passages, public.policy_documents, public.company_settings, public.tenants, public.order_items, public.orders, public.products, public.customers, public.categories, public.schema_migrations",
      );
    });
  }
  // The real migration runner, exactly as a learner runs it: every tenant database in one run.
  execFileSync(process.execPath, ["scripts/migrate.ts", "test"], { cwd: join(import.meta.dirname, ".."), stdio: "inherit" });

  // Test branch only: let the owner act AS the connector role (SET ROLE) without inheriting its
  // rights, so the planted-bug tests can plant a bug and try it as the connector inside one
  // transaction that is always rolled back. Roles belong to the branch, so once is enough.
  // Never done on live.
  const [shared] = databases;
  if (shared === undefined) throw new Error("no shared test database");
  await withVerifiedOwner(shared, async (client) => {
    await client.query("GRANT app_connector TO CURRENT_USER WITH INHERIT FALSE, SET TRUE");
  });
}
