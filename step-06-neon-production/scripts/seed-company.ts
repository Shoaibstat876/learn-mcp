// Copies the demo company's sample sales into ONE real company, so a signed-in account sees data.
//
//   npm run seed:dev -- <orgId>
//   npm run seed:live -- <orgId> --confirm      (only when approved)
//
// <orgId> is the company id from the sign-in database (D1 table "organization", column "id").
// Everything is copied in one transaction, keeping the demo's ids: every key includes org_id,
// so the same ids under another company never clash. A company that already has sales data is
// left untouched. Connection strings are read from git-ignored files and never printed.
//
// Row-level security: this copies one company's rows into another in one statement, which no
// single app.tenant_id could allow. It runs as the branch's owner role, which on Neon has
// BYPASSRLS (test/connector-role.test.ts records that), so the policies do not apply to it. That
// is exactly why the Worker never uses the owner role: it connects only as app_connector.

import pg from "pg";
import { COPY_STATEMENTS, DEMO_ORG } from "./seed-sql.ts";
import { connectTo, isTarget, safeMessage, verifyBranch } from "./targets.ts";

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

async function main(): Promise<void> {
  const [targetArg, orgId, ...rest] = process.argv.slice(2);
  if (!isTarget(targetArg) || targetArg === "test" || orgId === undefined) {
    throw new Error("Usage: node scripts/seed-company.ts <dev|live> <orgId> [--confirm]");
  }
  if (!SAFE_ID.test(orgId) || orgId === DEMO_ORG) throw new Error("The company id must be a real company's id (letters, digits, _ or -).");
  if (targetArg === "live" && !rest.includes("--confirm")) {
    throw new Error("Refusing to change the live branch without --confirm (npm run seed:live -- <orgId> --confirm).");
  }
  const { connectionString, endpointHint } = connectTo(targetArg);
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 15_000 });
  client.on("error", (error: Error & { code?: string }) => console.error(`connection error: ${error.code ?? error.name}`));
  await client.connect();
  try {
    const timelineHint = await verifyBranch(client, targetArg);
    console.log(`target: ${targetArg}  endpoint: ${endpointHint}  timeline: ${timelineHint}  company: ${orgId}`);
    await client.query("BEGIN");
    const existing = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [orgId]);
    if ((existing.rows[0]?.n ?? 0) > 0) {
      await client.query("ROLLBACK");
      console.log("This company already has sales data. Nothing was copied.");
      return;
    }
    for (const [table, sql] of COPY_STATEMENTS) {
      const result = await client.query(sql, [orgId]);
      console.log(`  ${table}: ${result.rowCount} rows`);
    }
    await client.query("COMMIT");
    console.log("Done: the company now has its own copy of the sample sales.");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(`seed: ${safeMessage(error)}`);
  process.exitCode = 1;
});
