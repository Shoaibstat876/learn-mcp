// Applies the numbered SQL files in db/migrations/ to EVERY tenant database on one Neon branch
// (the shared database, then each dedicated one), once each and in order, and records each in that
// database's public.schema_migrations with a checksum. Runs in Node.js, not the Worker.
//
//   npm run migrate:test                -> step-07-test, every tenant database (from .env.test)
//   npm run migrate:live -- --confirm   -> step-07, every tenant database (from .env.live), only when approved
// It runs as the branch's owner role. Afterwards it sets the connector role's password.
//   add "status" to list applied and pending files without changing anything.
//
// The connection string is read from the git-ignored file and never printed. Only the last
// characters of the branch's endpoint id are shown, so you can check which branch you hit.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { applyConnectorPassword } from "./connector.ts";
import { isTarget, safeMessage, tenantDatabases, verifyBranch, type Target, type TenantDatabase } from "./targets.ts";

// MIGRATIONS_DIR is overridable only so the runner's own tests can feed it an edited copy.
const MIGRATIONS_DIR = process.env.MIGRATIONS_DIR ?? join(import.meta.dirname, "..", "db", "migrations");
const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;
// Any fixed number: only one migration run per database at a time.
const LOCK_ID = 6_062_026;

/** Line endings are normalised, so a Windows checkout gives the same checksum as Linux. */
function checksum(sql: string): string {
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
}

function listMigrations(): { version: string; name: string; sql: string; sum: string }[] {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
  return files.map((file) => {
    const match = FILE_NAME.exec(file);
    if (match === null) throw new Error(`Bad migration file name "${file}": expected NNNN_name.sql`);
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    return { version: match[1] as string, name: file, sql, sum: checksum(sql) };
  });
}

async function main(): Promise<void> {
  const [targetArg, ...rest] = process.argv.slice(2);
  if (!isTarget(targetArg)) throw new Error("Usage: node scripts/migrate.ts <dev|test|live> [status] [--confirm]");
  const target = targetArg;
  const statusOnly = rest.includes("status");
  if (target === "live" && !statusOnly && !rest.includes("--confirm")) {
    throw new Error("Refusing to change the live branch without --confirm (npm run migrate:live -- --confirm).");
  }
  // Branch identity is checked here: no two credential files may share a Neon endpoint, and every
  // dedicated database must sit on the same branch as the shared one.
  const databases = tenantDatabases(target);
  console.log(`tenant databases on ${target}: ${databases.map((d) => d.label).join(", ")}`);
  // One database at a time. A failure stops the run with the failed database named; run it again
  // after the fix and the databases that are already up to date are skipped.
  for (const database of databases) await migrateDatabase(target, database, statusOnly);
}

async function migrateDatabase(target: Target, database: TenantDatabase, statusOnly: boolean): Promise<void> {
  const { connectionString, endpointHint, label } = database;
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 15_000 });
  client.on("error", (error: Error & { code?: string }) => console.error(`connection error: ${error.code ?? error.name}`));
  await client.connect();
  try {
    const timelineHint = await verifyBranch(client, target);
    console.log(`target: ${target}  database: ${label}  endpoint: ${endpointHint}  timeline: ${timelineHint}  mode: ${statusOnly ? "status" : "apply"}`);
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    // "status" only reads: it never creates the tracking table.
    if (!statusOnly) {
      await client.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version    text PRIMARY KEY CHECK (version ~ '^[0-9]{4}$'),
        name       text NOT NULL,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    }
    const tracked = (await client.query<{ t: string | null }>("SELECT to_regclass('public.schema_migrations')::text AS t")).rows[0]?.t;
    const applied = new Map(
      tracked == null
        ? []
        : (await client.query<{ version: string; checksum: string }>("SELECT version, checksum FROM public.schema_migrations")).rows.map(
            (row) => [row.version, row.checksum] as const,
          ),
    );

    for (const migration of listMigrations()) {
      const done = applied.get(migration.version);
      if (done !== undefined) {
        // An applied file must never change: write a new numbered migration instead.
        if (done !== migration.sum) throw new Error(`${migration.name} was edited after it was applied. Restore it and add a new migration.`);
        console.log(`  applied  ${migration.name}`);
        continue;
      }
      if (statusOnly) {
        console.log(`  pending  ${migration.name}`);
        continue;
      }
      // One transaction per file: it applies completely or not at all.
      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query("INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [
          migration.version,
          migration.name,
          migration.sum,
        ]);
        await client.query("COMMIT");
        console.log(`  APPLIED  ${migration.name}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${migration.name} failed and was rolled back: ${(error as Error).message}`);
      }
    }
    // 0005 creates the connector role without a password; give it this branch's password
    // (from the git-ignored credential file) so the Worker and Hyperdrive can sign in as it.
    if (!statusOnly && (await applyConnectorPassword(client, target))) console.log("  connector role password set");
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
    await client.end();
  }
}

main().catch((error: unknown) => {
  // Connection errors can name the host; safeMessage hides it, and anything shaped like a URL.
  console.error(`migrate: ${safeMessage(error)}`);
  process.exitCode = 1;
});
