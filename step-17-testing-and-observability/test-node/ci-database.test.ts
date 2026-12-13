// Step 17: the disposable CI database guard (scripts/ci-database.ts), with no database at all.
// Each unsafe set-up must be refused BEFORE a connection string is handed out, and a connected
// database that is not this run's disposable one must be refused before anything is changed.
// The values below are made up for these tests; no server listens on them.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CI_MODE_VARIABLE, ciDatabaseConfig, ciMarker, isCiDisposableMode, verifyCiDatabase, type Env } from "../scripts/ci-database.ts";

const OWNER = "owner-password-for-this-test-only";
const CONNECTOR = "c".repeat(43);
const SAFE: Env = {
  [CI_MODE_VARIABLE]: "ci-disposable",
  CI: "true",
  GITHUB_ACTIONS: "true",
  GITHUB_RUN_ID: "123456",
  CI_DATABASE_URL: `postgresql://stockroom_ci_owner:${OWNER}@127.0.0.1:5432/stockroom_ci`,
  CI_ENTERPRISE_DATABASE_URL: `postgresql://stockroom_ci_owner:${OWNER}@127.0.0.1:5432/stockroom_ci_enterprise`,
  CI_CONNECTOR_PASSWORD: CONNECTOR,
};

function withStepDir<T>(files: string[], work: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "step17-ci-guard-"));
  try {
    for (const file of files) writeFileSync(join(dir, file), "PLACEHOLDER=1\n");
    return work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const refuses = (env: Env, reason: RegExp, files: string[] = []) =>
  withStepDir(files, (dir) => assert.throws(() => ciDatabaseConfig(env, dir), reason));

test("accepts only the complete, safe CI set-up, and forces plain TCP on the loopback", () => {
  const config = withStepDir([], (dir) => ciDatabaseConfig(SAFE, dir));
  assert.equal(new URL(config.shared).pathname, "/stockroom_ci");
  assert.equal(new URL(config.enterprise).pathname, "/stockroom_ci_enterprise");
  assert.equal(new URL(config.shared).searchParams.get("sslmode"), "disable");
  assert.equal(config.runId, "123456");
  assert.equal(config.connectorPassword, CONNECTOR);
});

test("CI mode is off without the variable, and an unknown mode is refused, not ignored", () => {
  assert.equal(isCiDisposableMode({}), false);
  assert.equal(isCiDisposableMode({ [CI_MODE_VARIABLE]: "" }), false);
  assert.throws(() => isCiDisposableMode({ [CI_MODE_VARIABLE]: "ci" }), /unknown mode/);
  assert.throws(() => isCiDisposableMode({ [CI_MODE_VARIABLE]: "CI-DISPOSABLE" }), /unknown mode/);
});

test("refuses without the explicit disposable mode", () => {
  refuses({ ...SAFE, [CI_MODE_VARIABLE]: undefined }, /is not set/);
});

test("refuses off a GitHub Actions runner, or without a numeric run id", () => {
  refuses({ ...SAFE, CI: undefined }, /GitHub Actions runner/);
  refuses({ ...SAFE, GITHUB_ACTIONS: "false" }, /GitHub Actions runner/);
  refuses({ ...SAFE, GITHUB_RUN_ID: undefined }, /GITHUB_RUN_ID/);
  refuses({ ...SAFE, GITHUB_RUN_ID: "12; DROP" }, /GITHUB_RUN_ID/);
});

test("refuses a mixed set-up: any Neon or live variable, or any credential file next to it", () => {
  for (const name of ["DATABASE_URL", "TEST_DATABASE_URL", "LIVE_DATABASE_URL", "LIVE_ENTERPRISE_DATABASE_URL", "TEST_NEON_TIMELINE_ID"]) {
    refuses({ ...SAFE, [name]: "set" }, /Neon or live variables/);
  }
  for (const file of [".env.test", ".env.live", ".env.dev"]) refuses(SAFE, /credential files exist/, [file]);
});

test("refuses a target that is not the runner's own loopback server", () => {
  const swap = (from: string, to: string) => ({ ...SAFE, CI_DATABASE_URL: (SAFE.CI_DATABASE_URL as string).replace(from, to) });
  refuses(swap("127.0.0.1", "ep-example-123456.us-east-2.aws.neon.tech"), /loopback/);
  refuses(swap("127.0.0.1", "10.0.0.5"), /loopback/);
  refuses(swap("127.0.0.1:5432", "127.0.0.1"), /port 5432/);
  refuses(swap("127.0.0.1:5432", "127.0.0.1:6543"), /port 5432/);
  refuses(swap("postgresql:", "mysql:"), /not a postgres URL/);
  refuses({ ...SAFE, CI_DATABASE_URL: "not a url" }, /not a URL/);
  refuses({ ...SAFE, CI_DATABASE_URL: undefined }, /CI_DATABASE_URL is not set/);
  refuses({ ...SAFE, CI_DATABASE_URL: `${SAFE.CI_DATABASE_URL}?options=-c%20role%3Dpostgres` }, /unexpected parameter/);
});

test("refuses the wrong database or role names, each URL checked on its own", () => {
  refuses({ ...SAFE, CI_DATABASE_URL: (SAFE.CI_DATABASE_URL as string).replace(/\/stockroom_ci$/, "/neondb") }, /database stockroom_ci/);
  refuses({ ...SAFE, CI_ENTERPRISE_DATABASE_URL: SAFE.CI_DATABASE_URL }, /database stockroom_ci_enterprise/);
  refuses({ ...SAFE, CI_DATABASE_URL: (SAFE.CI_DATABASE_URL as string).replace("stockroom_ci_owner", "postgres") }, /sign in as stockroom_ci_owner/);
  refuses({ ...SAFE, CI_ENTERPRISE_DATABASE_URL: (SAFE.CI_ENTERPRISE_DATABASE_URL as string).replace("stockroom_ci_owner", "app_connector") }, /sign in as stockroom_ci_owner/);
  refuses({ ...SAFE, CI_DATABASE_URL: (SAFE.CI_DATABASE_URL as string).replace(`:${OWNER}@`, "@") }, /no password/);
  refuses({ ...SAFE, CI_ENTERPRISE_DATABASE_URL: (SAFE.CI_ENTERPRISE_DATABASE_URL as string).replace("127.0.0.1", "localhost") }, /same disposable server/);
});

test("refuses a missing, malformed or reused connector password", () => {
  refuses({ ...SAFE, CI_CONNECTOR_PASSWORD: undefined }, /CI_CONNECTOR_PASSWORD/);
  refuses({ ...SAFE, CI_CONNECTOR_PASSWORD: "short" }, /CI_CONNECTOR_PASSWORD/);
  const same = "s".repeat(43);
  refuses({ ...SAFE, CI_CONNECTOR_PASSWORD: same, CI_DATABASE_URL: (SAFE.CI_DATABASE_URL as string).replace(OWNER, same), CI_ENTERPRISE_DATABASE_URL: (SAFE.CI_ENTERPRISE_DATABASE_URL as string).replace(OWNER, same) }, /must differ/);
});

test("no refusal message repeats a password or a full URL", () => {
  const leaky = { ...SAFE, CI_DATABASE_URL: (SAFE.CI_DATABASE_URL as string).replace("127.0.0.1", "db.example.com") };
  withStepDir([], (dir) => {
    try {
      ciDatabaseConfig(leaky, dir);
      assert.fail("should have refused");
    } catch (error) {
      assert.doesNotMatch((error as Error).message, new RegExp(`${OWNER}|postgres(ql)?://|example\\.com`));
    }
  });
});

// A stand-in client that answers the identity query with the given row.
const client = (row: Record<string, unknown> | undefined) => ({ query: async () => ({ rows: row === undefined ? [] : [row] }) }) as never;
const GOOD_ROW = { db: "stockroom_ci", role: "stockroom_ci_owner", superuser: false, timeline: null, marker: ciMarker("123456") };

test("after connecting, accepts only this run's disposable database", async () => {
  assert.equal(await verifyCiDatabase(client(GOOD_ROW), "123456"), "ci-disposable stockroom_ci");
  assert.equal(await verifyCiDatabase(client({ ...GOOD_ROW, db: "stockroom_ci_enterprise", timeline: "" }), "123456"), "ci-disposable stockroom_ci_enterprise");
});

test("after connecting, refuses any database that does not identify itself positively", async () => {
  await assert.rejects(verifyCiDatabase(client(undefined), "123456"), /did not identify itself/);
  await assert.rejects(verifyCiDatabase(client({ ...GOOD_ROW, db: "neondb" }), "123456"), /not a CI database/);
  await assert.rejects(verifyCiDatabase(client({ ...GOOD_ROW, role: "postgres" }), "123456"), /role other than/);
  await assert.rejects(verifyCiDatabase(client({ ...GOOD_ROW, superuser: true }), "123456"), /not be a superuser/);
  await assert.rejects(verifyCiDatabase(client({ ...GOOD_ROW, superuser: null }), "123456"), /must exist/);
  await assert.rejects(verifyCiDatabase(client({ ...GOOD_ROW, timeline: "0123456789abcdef0123456789abcdef" }), "123456"), /Neon timeline/);
  await assert.rejects(verifyCiDatabase(client({ ...GOOD_ROW, marker: null }), "123456"), /disposable marker/);
  await assert.rejects(verifyCiDatabase(client({ ...GOOD_ROW, marker: ciMarker("999") }), "123456"), /disposable marker/);
});

// targets.ts and connector.ts, the modules the migration runner and the database suite use, in a
// child process with a controlled environment (no database is reached: each call refuses first).
import { spawnSync } from "node:child_process";

function inChild(code: string, env: Env) {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(CI|GITHUB_|STOCKROOM_|CI_)/.test(key)) clean[key] = value;
  }
  for (const [key, value] of Object.entries(env)) if (value !== undefined) clean[key] = value;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: join(import.meta.dirname, ".."), env: clean, encoding: "utf8" });
  return `${run.stdout}${run.stderr}`;
}

test("on a CI runner without the disposable mode, no credential file is ever read", () => {
  const out = inChild(`import("./scripts/targets.ts").then((m) => m.connectTo("test")).then(() => console.log("READ"), (e) => console.log("ERR", e.message))`, { CI: "true" });
  assert.match(out, /ERR Refusing: a CI run reads no credential file/);
  assert.doesNotMatch(out, /READ/);
});

test("in CI disposable mode, the live and dev targets are refused outright", () => {
  for (const target of ["live", "dev"]) {
    const out = inChild(`import("./scripts/targets.ts").then((m) => m.tenantDatabases("${target}")).then(() => console.log("READ"), (e) => console.log("ERR", e.message))`, SAFE);
    assert.match(out, new RegExp(`ERR Refusing: disposable mode serves only the test target, not ${target}`));
  }
  const out = inChild(`import("./scripts/connector.ts").then((m) => m.connectorPassword("live")).then(() => console.log("READ"), (e) => console.log("ERR", e.message))`, SAFE);
  assert.match(out, /ERR Refusing: disposable mode serves only the test target, not live/);
});

test("in CI disposable mode, verifyBranch uses the disposable identity check, not a timeline file", () => {
  const out = inChild(
    `import("./scripts/targets.ts").then((m) => m.verifyBranch({ query: async () => ({ rows: [{ db: "neondb", role: "x", superuser: false, timeline: "abc", marker: null }] }) }, "test")).then(() => console.log("ACCEPTED"), (e) => console.log("ERR", e.message))`,
    SAFE,
  );
  // Either the guard refuses the set-up (credential files present on this machine) or the identity check refuses the database.
  assert.match(out, /ERR Refusing: (connected to a database that is not a CI database|credential files exist)/);
  assert.doesNotMatch(out, /ACCEPTED/);
});
