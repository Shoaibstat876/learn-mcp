// Tests for the migration runner itself, in Node.js (where it runs), against the step-10-test
// branch that the Vitest run has just reset and migrated. Run by `npm test` after Vitest.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const STEP = join(import.meta.dirname, "..");
const MIGRATIONS = join(STEP, "db", "migrations");

function migrate(args: string[], migrationsDir?: string) {
  const env = { ...process.env };
  if (migrationsDir) env.MIGRATIONS_DIR = migrationsDir;
  const run = spawnSync(process.execPath, ["scripts/migrate.ts", ...args], { cwd: STEP, env, encoding: "utf8" });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}

function copyOfMigrations(): string {
  const dir = mkdtempSync(join(tmpdir(), "step06-migrations-"));
  cpSync(MIGRATIONS, dir, { recursive: true });
  return dir;
}

test("a second run applies nothing: every file is already recorded", () => {
  const run = migrate(["test"]);
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /applied {2}0004_third_normal_form\.sql/);
  assert.doesNotMatch(run.out, /APPLIED/);
});

test("one run covers every tenant database: the shared one and the dedicated one, each fully migrated", () => {
  const run = migrate(["test", "status"]);
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /tenant databases on test: shared, enterprise/);
  assert.match(run.out, /database: shared /);
  assert.match(run.out, /database: enterprise /);
  assert.equal(run.out.match(/applied {2}0007_tenancy\.sql/g)?.length, 2, run.out);
  // Step 08: pgvector and the passages reach every tenant database too.
  assert.equal(run.out.match(/applied {2}0008_semantic_search\.sql/g)?.length, 2, run.out);
  assert.doesNotMatch(run.out, /pending/);
});

test("an applied migration that was edited is refused, and nothing runs", () => {
  const dir = copyOfMigrations();
  try {
    appendFileSync(join(dir, "0002_first_normal_form.sql"), "\n-- an edit after the fact\n");
    const run = migrate(["test"], dir);
    assert.equal(run.status, 1);
    assert.match(run.out, /0002_first_normal_form\.sql was edited after it was applied/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("line endings alone do not count as an edit (Windows and Linux checkouts agree)", () => {
  const dir = copyOfMigrations();
  try {
    const file = join(dir, "0003_second_normal_form.sql");
    writeFileSync(file, readFileSync(file, "utf8").replace(/\r?\n/g, "\r\n"));
    assert.equal(migrate(["test", "status"], dir).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a badly named file is refused", () => {
  const dir = copyOfMigrations();
  try {
    writeFileSync(join(dir, "5_no_padding.sql"), "SELECT 1;");
    const run = migrate(["test", "status"], dir);
    assert.equal(run.status, 1);
    assert.match(run.out, /Bad migration file name "5_no_padding\.sql"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the live branch is never changed without --confirm", () => {
  const run = migrate(["live"]);
  assert.equal(run.status, 1);
  assert.match(run.out, /Refusing to change the live branch without --confirm/);
});

test("output never shows a connection string or a Neon host", () => {
  const run = migrate(["test", "status"]);
  assert.doesNotMatch(run.out, /postgres(ql)?:\/\/|neon\.tech/);
});
