// Step 17: tests for scripts/check-architecture.sh, the architecture check CI runs on every push.
// Every test works on a COPY of src/ in a temporary folder: the planted violations below exist only
// there, for the length of one test, and never in the step folder or in Git.
//
//   clean copy          -> exit 0
//   one planted break   -> exit 1, naming the rule and the file:line (one test per rule, A1 to A5)
//   a missing folder    -> exit 2 (the check could not run, so it fails)
//   a failing search    -> exit 2 (grep's error is not mistaken for "no matches")
//   a blind search      -> exit 2 (a grep that never matches fails the positive checks)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findBash } from "../scripts/run-architecture-check.ts";

const STEP = join(import.meta.dirname, "..");
const SCRIPT = join(STEP, "scripts", "check-architecture.sh").replace(/\\/g, "/");
const posix = (path: string) => path.replace(/\\/g, "/");

function withCopy<T>(work: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "step17-arch-"));
  try {
    cpSync(join(STEP, "src"), join(root, "src"), { recursive: true, filter: (path) => !path.endsWith(".generated.ts") });
    return work(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function check(root: string, env: Record<string, string> = {}) {
  const run = spawnSync(findBash(), [SCRIPT, posix(root)], { encoding: "utf8", env: { ...process.env, ...env } });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}

/** Appends one line to a copied file and returns the 1-based line number it landed on. */
function plant(root: string, file: string, line: string): number {
  const path = join(root, file);
  const before = readFileSync(path, "utf8");
  const sep = before.endsWith("\n") ? "" : "\n";
  appendFileSync(path, `${sep}${line}\n`);
  return before.split("\n").length + (sep === "" ? 0 : 1);
}

function assertViolation(rule: RegExp, file: string, line: string) {
  withCopy((root) => {
    const at = plant(root, file, line);
    const run = check(root);
    assert.equal(run.status, 1, run.out);
    assert.match(run.out, rule);
    assert.ok(run.out.includes(`${file}:${at}:`), `expected ${file}:${at} in:\n${run.out}`);
    assert.match(run.out, /FAILED, 1 violation/);
  });
}

test("the clean source passes every rule", () => {
  withCopy((root) => {
    const run = check(root);
    assert.equal(run.status, 0, run.out);
    assert.match(run.out, /architecture check: passed \(rules A1 to A5/);
  });
});

test("A1: a tool importing the database driver fails, with the rule and file:line", () => {
  assertViolation(/\[A1 database driver\]/, "src/tools/list-orders.ts", `import pg from "pg";`);
});

test("A1: other spellings of a driver import are caught too", () => {
  for (const line of [`const pg = await import("pg");`, `import { neon } from "@neondatabase/serverless";`, `import postgres from "postgres";`, `import type { Client } from "pg";`]) {
    assertViolation(/\[A1 database driver\]/, "src/tools/list-orders.ts", line);
  }
});

test("A2: a transaction or a tenant setting outside the tenant module fails; a savepoint does not", () => {
  assertViolation(/\[A2 transaction or tenant setting\]/, "src/tools/list-orders.ts", `await db.query("COMMIT");`);
  assertViolation(/\[A2 transaction or tenant setting\]/, "src/imports/consumer.ts", `await db.query("SELECT set_config('app.tenant_id', $1, true)", [x]);`);
  withCopy((root) => {
    plant(root, "src/imports/consumer.ts", `await db.query("RELEASE SAVEPOINT import_row");`);
    const run = check(root);
    assert.equal(run.status, 0, run.out);
  });
});

test("A3: a hand-built Durable Object name, tenant key or KV key fails", () => {
  assertViolation(/\[A3 Durable Object name\]/, "src/state/user-state.ts", "const stub = namespace.get(namespace.idFromName(someName));");
  assertViolation(/\[A3 tenant key prefix\]/, "src/tools/company-tools.ts", "const key = `org:${tenant.orgId}:settings`;");
  withCopy((root) => {
    writeFileSync(join(root, "src", "tools", "kv-shortcut.ts"), `export async function read(env: Env, key: string) {\n  return env.SETTINGS_KV.get(key);\n}\n`);
    const run = check(root);
    assert.equal(run.status, 1, run.out);
    assert.match(run.out, /\[A3 KV key\] src\/tools\/kv-shortcut\.ts:2:/);
  });
});

test("A4: a tool input that takes a company or user id fails", () => {
  assertViolation(/\[A4 tool input identity\]/, "src/tools/list-orders.ts", `const Extra = z.object({ orgId: z.string() });`);
  assertViolation(/\[A4 tool input identity\]/, "src/tools/list-orders.ts", `const Extra = z.object({ user_id: z.string().optional() });`);
});

test("A5: a secret read outside its own module fails", () => {
  assertViolation(/\[A5 secret access\]/, "src/tools/list-orders.ts", `const s = env.BETTER_AUTH_SECRET;`);
  assertViolation(/\[A5 secret access\]/, "src/auth/index.ts", `const k = env.REQUEST_STATE_HMAC_KEY;`);
});

test("a missing folder or file stops the check with exit 2, never a pass", () => {
  withCopy((root) => {
    rmSync(join(root, "src", "tools"), { recursive: true, force: true });
    const run = check(root);
    assert.equal(run.status, 2, run.out);
    assert.match(run.out, /ARCHITECTURE CHECK ERROR: expected folder src\/tools is missing/);
  });
  withCopy((root) => {
    rmSync(join(root, "src", "db", "tenant-db.ts"));
    const run = check(root);
    assert.equal(run.status, 2, run.out);
    assert.match(run.out, /expected file src\/db\/tenant-db\.ts is missing/);
  });
  const run = check(join(tmpdir(), "step17-arch-does-not-exist"));
  assert.equal(run.status, 2, run.out);
});

/** A stand-in grep that always exits with `code`, written for one test. */
function fakeGrep(root: string, code: number): string {
  const path = join(root, `fake-grep-${code}.sh`);
  writeFileSync(path, `#!/usr/bin/env bash\nexit ${code}\n`, { mode: 0o755 });
  return posix(path);
}

test("a search that fails (grep exit 2) stops the check with exit 2", () => {
  withCopy((root) => {
    const run = check(root, { ARCH_CHECK_GREP: fakeGrep(root, 2) });
    assert.equal(run.status, 2, run.out);
    assert.match(run.out, /a search failed \(grep exit 2\)/);
  });
});

test("a search that silently finds nothing (grep always exit 1) fails the positive checks with exit 2", () => {
  withCopy((root) => {
    const run = check(root, { ARCH_CHECK_GREP: fakeGrep(root, 1) });
    assert.equal(run.status, 2, run.out);
    assert.match(run.out, /A1: the pg import not found in src\/db\/tenant-db\.ts/);
  });
});
