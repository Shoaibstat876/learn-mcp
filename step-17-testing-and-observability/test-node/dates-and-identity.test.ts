// Two regressions, tested in Node.js where they can actually happen:
//
// 1. Dates. pg turns a Postgres `date` into a JavaScript Date in the process's time zone, so in
//    Pakistan (UTC+5) 2025-12-12 printed as 2025-12-11T19:00Z. The Workers runtime runs in UTC,
//    so the Vitest suite could never show this bug; here we force Asia/Karachi and check that
//    every date the questions return is plain YYYY-MM-DD / YYYY-MM text, unchanged.
// 2. Branch identity. verifyBranch must refuse a database whose timeline is not the recorded one.

process.env.TZ = "Asia/Karachi";

import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { disposableProfile } from "../scripts/ci-database.ts";
import { connectTo, verifyBranch } from "../scripts/targets.ts";
import { ALL_TIME, QUESTIONS } from "../src/db/questions.ts";

// Step 17: in CI the "test" target is the run's disposable Postgres (scripts/ci-database.ts), whose
// identity check replaces the Neon timeline check. Both backends are asserted explicitly; nothing is skipped.
const DISPOSABLE = disposableProfile();
const CI = DISPOSABLE !== null;

async function run(question: keyof typeof QUESTIONS) {
  const client = new pg.Client({ connectionString: connectTo("test").connectionString, options: "-c default_transaction_read_only=on" });
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query(QUESTIONS[question].sql, ["demo-stockroom", ALL_TIME.from, ALL_TIME.to, 30])).rows;
  } finally {
    await client.end();
  }
}

test("dates come back as unshifted text even in a UTC+5 time zone", async () => {
  assert.equal(new Date("2025-12-12T00:00:00").getTimezoneOffset(), -300, "TZ should be Asia/Karachi");
  const harbor = (await run("repeat_customers")).find((row) => row.customer === "Harbor Mart");
  assert.deepEqual(harbor, { customer: "Harbor Mart", orders: 12, first_order: "2025-12-08", last_order: "2026-11-08" });
  const largest = await run("largest_orders");
  assert.equal(largest[0].order_date, "2026-04-22");
  for (const row of largest) assert.match(row.order_date, /^\d{4}-\d{2}-\d{2}$/);
  const months = (await run("monthly_revenue")).map((row) => row.month);
  assert.equal(months[0], "2025-12");
  assert.equal(months.at(-1), "2026-11");
});

test("verifyBranch refuses a database whose timeline is not the recorded one", async () => {
  const fake = { query: async () => ({ rows: [{ t: "00000000000000000000000000ffffff" }] }) } as unknown as pg.Client;
  await assert.rejects(verifyBranch(fake, "test"), CI ? /is not a (CI|local disposable) database/ : /not the recorded test timeline/);
  await assert.rejects(verifyBranch(fake, "live"), CI ? /serves only the test target/ : /not the recorded live timeline/);
});

test("verifyBranch accepts the real test branch", async () => {
  const client = new pg.Client({ connectionString: connectTo("test").connectionString, options: "-c default_transaction_read_only=on" });
  client.on("error", () => {});
  await client.connect();
  try {
    assert.match(await verifyBranch(client, "test"), CI ? new RegExp(`^${DISPOSABLE?.mode} ${DISPOSABLE?.databases.shared}$`) : /^\.\.\.[0-9a-f]{6}$/);
  } finally {
    await client.end();
  }
});
