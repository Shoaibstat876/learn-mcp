// Runs once, in Node.js, before the tests: resets the step-06-test Neon branch and applies the
// migrations with the real runner, so every run starts from the same known database.
//
// This DROPS tables, so it checks the target three times before touching anything:
//   1. connectTo("test") refuses if .env.test shares a Neon endpoint with .dev.vars or .env.live;
//   2. verifyBranch refuses unless the database reports the recorded step-06-test timeline id;
//   3. it refuses a database holding any table this step did not create.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import pg from "pg";
import { connectTo, verifyBranch } from "../scripts/targets.ts";

const OURS = new Set([
  "public.categories", "public.customers", "public.products", "public.orders", "public.order_items",
  "public.schema_migrations", "staging.flat_sales", "staging.sales_lines_1nf", "staging.orders_2nf",
  "staging.products_2nf", "staging.order_lines_2nf",
]);

export default async function setup(): Promise<void> {
  const { connectionString, endpointHint } = connectTo("test");
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 15_000 });
  client.on("error", () => {});
  await client.connect();
  try {
    await verifyBranch(client, "test");
    const { rows } = await client.query<{ t: string }>(
      "SELECT table_schema || '.' || table_name AS t FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')",
    );
    const foreign = rows.map((row) => row.t).filter((t) => !OURS.has(t));
    if (foreign.length > 0) {
      throw new Error(`Refusing to reset the test branch (${endpointHint}): it holds ${foreign.length} table(s) this step did not create.`);
    }
    await client.query("DROP SCHEMA IF EXISTS staging CASCADE");
    await client.query(
      "DROP TABLE IF EXISTS public.order_items, public.orders, public.products, public.customers, public.categories, public.schema_migrations",
    );
  } finally {
    await client.end();
  }
  // The real migration runner, exactly as a learner runs it.
  execFileSync(process.execPath, ["scripts/migrate.ts", "test"], { cwd: join(import.meta.dirname, ".."), stdio: "inherit" });

  // Test branch only: let the owner act AS the connector role (SET ROLE) without inheriting its
  // rights, so the planted-bug tests can plant a bug and try it as the connector inside one
  // transaction that is always rolled back. Never done on dev or live.
  const owner = new pg.Client({ connectionString, connectionTimeoutMillis: 15_000 });
  owner.on("error", () => {});
  await owner.connect();
  try {
    await verifyBranch(owner, "test");
    await owner.query("GRANT app_connector TO CURRENT_USER WITH INHERIT FALSE, SET TRUE");
  } finally {
    await owner.end();
  }
}
