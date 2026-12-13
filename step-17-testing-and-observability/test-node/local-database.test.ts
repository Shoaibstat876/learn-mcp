// Step 17: the local-disposable mode (scripts/ci-database.ts, scripts/local-db.ts), with no database.
// It exists so the database suite can run on this machine without pretending to be GitHub
// Actions. It must be as strict as the CI mode, and the two modes must never accept each other's
// set-up. The values below are made up for these tests; no server listens on them.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CI_MODE_VARIABLE,
  CI_PROFILE,
  LOCAL_PROFILE,
  ciDatabaseConfig,
  disposableDatabaseConfig,
  disposableMarker,
  disposableProfile,
  isCiDisposableMode,
  isDisposableMode,
  verifyDisposableDatabase,
  type Env,
} from "../scripts/ci-database.ts";
import { IMAGE } from "../scripts/local-db.ts";

const OWNER = "owner-password-for-this-test-only";
const CONNECTOR = "c".repeat(43);
const RUN = "0123456789abcdef";
const SAFE: Env = {
  [CI_MODE_VARIABLE]: "local-disposable",
  STOCKROOM_LOCAL_RUN_ID: RUN,
  STOCKROOM_LOCAL_DATABASE_URL: `postgresql://stockroom_local_owner:${OWNER}@127.0.0.1:55432/stockroom_local`,
  STOCKROOM_LOCAL_ENTERPRISE_DATABASE_URL: `postgresql://stockroom_local_owner:${OWNER}@127.0.0.1:55432/stockroom_local_enterprise`,
  STOCKROOM_LOCAL_CONNECTOR_PASSWORD: CONNECTOR,
};

function withStepDir<T>(files: string[], work: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "step17-local-guard-"));
  try {
    for (const file of files) writeFileSync(join(dir, file), "PLACEHOLDER=1\n");
    return work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const refuses = (env: Env, reason: RegExp, files: string[] = []) => withStepDir(files, (dir) => assert.throws(() => disposableDatabaseConfig(env, dir), reason));
const url = (key: "STOCKROOM_LOCAL_DATABASE_URL" | "STOCKROOM_LOCAL_ENTERPRISE_DATABASE_URL") => SAFE[key] as string;

test("accepts only the complete local set-up, on its own port, and forces plain TCP on the loopback", () => {
  const config = withStepDir([], (dir) => disposableDatabaseConfig(SAFE, dir));
  assert.equal(config.profile, LOCAL_PROFILE);
  assert.equal(new URL(config.shared).port, "55432");
  assert.equal(new URL(config.shared).pathname, "/stockroom_local");
  assert.equal(new URL(config.enterprise).pathname, "/stockroom_local_enterprise");
  assert.equal(new URL(config.shared).searchParams.get("sslmode"), "disable");
  assert.deepEqual([config.runId, config.connectorPassword], [RUN, CONNECTOR]);
  assert.equal(isDisposableMode(SAFE), true);
  assert.equal(isCiDisposableMode(SAFE), false, "local mode is not CI mode");
});

test("the mode variable: unset means Neon, an unknown or misspelt mode is refused", () => {
  assert.equal(disposableProfile({}), null);
  assert.equal(disposableProfile({ [CI_MODE_VARIABLE]: "" }), null);
  for (const bad of ["local", "LOCAL-DISPOSABLE", "local-disposable ", "disposable"]) assert.throws(() => disposableProfile({ [CI_MODE_VARIABLE]: bad }), /unknown mode/);
});

test("never on a CI runner, and never with a missing or malformed run id", () => {
  refuses({ ...SAFE, CI: "true" }, /never runs on a CI runner/);
  refuses({ ...SAFE, GITHUB_ACTIONS: "true" }, /never runs on a CI runner/);
  refuses({ ...SAFE, STOCKROOM_LOCAL_RUN_ID: undefined }, /STOCKROOM_LOCAL_RUN_ID is missing/);
  refuses({ ...SAFE, STOCKROOM_LOCAL_RUN_ID: "123456" }, /16 lowercase hex/);
  refuses({ ...SAFE, STOCKROOM_LOCAL_RUN_ID: RUN.toUpperCase() }, /16 lowercase hex/);
});

test("the modes never accept each other's set-up", () => {
  // CI's own API refuses local mode, even when everything else is complete.
  withStepDir([], (dir) => assert.throws(() => ciDatabaseConfig(SAFE, dir), /ci-disposable is not set/));
  // CI values in local mode are not read: the local variables are required.
  const ciShaped: Env = {
    [CI_MODE_VARIABLE]: "local-disposable",
    STOCKROOM_LOCAL_RUN_ID: RUN,
    CI_DATABASE_URL: `postgresql://stockroom_ci_owner:${OWNER}@127.0.0.1:5432/stockroom_ci`,
    CI_ENTERPRISE_DATABASE_URL: `postgresql://stockroom_ci_owner:${OWNER}@127.0.0.1:5432/stockroom_ci_enterprise`,
    CI_CONNECTOR_PASSWORD: CONNECTOR,
  };
  refuses(ciShaped, /STOCKROOM_LOCAL_DATABASE_URL is not set/);
  // The CI names and port inside the local variables are refused.
  refuses({ ...SAFE, STOCKROOM_LOCAL_DATABASE_URL: `postgresql://stockroom_ci_owner:${OWNER}@127.0.0.1:55432/stockroom_local` }, /sign in as stockroom_local_owner/);
  refuses({ ...SAFE, STOCKROOM_LOCAL_DATABASE_URL: url("STOCKROOM_LOCAL_DATABASE_URL").replace(/\/stockroom_local$/, "/stockroom_ci") }, /database stockroom_local/);
});

test("refuses port 5432 (another Postgres may own it), a missing port, and anything off the loopback", () => {
  refuses({ ...SAFE, STOCKROOM_LOCAL_DATABASE_URL: url("STOCKROOM_LOCAL_DATABASE_URL").replace(":55432", ":5432") }, /port 55432/);
  refuses({ ...SAFE, STOCKROOM_LOCAL_DATABASE_URL: url("STOCKROOM_LOCAL_DATABASE_URL").replace(":55432", "") }, /port 55432/);
  refuses({ ...SAFE, STOCKROOM_LOCAL_ENTERPRISE_DATABASE_URL: url("STOCKROOM_LOCAL_ENTERPRISE_DATABASE_URL").replace("127.0.0.1", "192.168.1.20") }, /loopback/);
  refuses({ ...SAFE, STOCKROOM_LOCAL_DATABASE_URL: url("STOCKROOM_LOCAL_DATABASE_URL").replace("127.0.0.1", "ep-x.neon.tech") }, /loopback/);
  refuses({ ...SAFE, STOCKROOM_LOCAL_ENTERPRISE_DATABASE_URL: url("STOCKROOM_LOCAL_ENTERPRISE_DATABASE_URL").replace("127.0.0.1", "localhost") }, /same disposable server/);
  refuses({ ...SAFE, STOCKROOM_LOCAL_DATABASE_URL: `${url("STOCKROOM_LOCAL_DATABASE_URL")}?host=/tmp` }, /unexpected parameter/);
});

test("refuses a mixed set-up: Neon or live variables, credential files, or a reused password", () => {
  for (const name of ["DATABASE_URL", "TEST_DATABASE_URL", "LIVE_DATABASE_URL", "TEST_NEON_TIMELINE_ID"]) refuses({ ...SAFE, [name]: "x" }, new RegExp(`Neon or live variables.*${name}`));
  for (const file of [".env.test", ".env.live", ".env.dev"]) refuses(SAFE, new RegExp(`credential files exist.*\\${file}`), [file]);
  const same = "s".repeat(43);
  refuses({ ...SAFE, STOCKROOM_LOCAL_CONNECTOR_PASSWORD: same, STOCKROOM_LOCAL_DATABASE_URL: url("STOCKROOM_LOCAL_DATABASE_URL").replace(OWNER, same), STOCKROOM_LOCAL_ENTERPRISE_DATABASE_URL: url("STOCKROOM_LOCAL_ENTERPRISE_DATABASE_URL").replace(OWNER, same) }, /must differ/);
  refuses({ ...SAFE, STOCKROOM_LOCAL_CONNECTOR_PASSWORD: "short" }, /STOCKROOM_LOCAL_CONNECTOR_PASSWORD is missing or malformed/);
});

test("no refusal message repeats a password or a full URL", () => {
  withStepDir([], (dir) => {
    try {
      disposableDatabaseConfig({ ...SAFE, STOCKROOM_LOCAL_DATABASE_URL: url("STOCKROOM_LOCAL_DATABASE_URL").replace("127.0.0.1", "db.example.com") }, dir);
      assert.fail("should refuse");
    } catch (error) {
      assert.doesNotMatch((error as Error).message, new RegExp(`${OWNER}|db\\.example\\.com|postgresql://`));
    }
  });
});

const client = (row: Record<string, unknown> | undefined) => ({ query: async () => ({ rows: row === undefined ? [] : [row] }) }) as never;
const LOCAL_ROW = { db: "stockroom_local", role: "stockroom_local_owner", superuser: false, timeline: null, marker: disposableMarker(LOCAL_PROFILE, RUN) };

test("after connecting, accepts only this container's database, and refuses everything else", async () => {
  assert.equal(await verifyDisposableDatabase(client(LOCAL_ROW), LOCAL_PROFILE, RUN), "local-disposable stockroom_local");
  assert.equal(await verifyDisposableDatabase(client({ ...LOCAL_ROW, db: "stockroom_local_enterprise" }), LOCAL_PROFILE, RUN), "local-disposable stockroom_local_enterprise");
  await assert.rejects(verifyDisposableDatabase(client({ ...LOCAL_ROW, db: "postgres" }), LOCAL_PROFILE, RUN), /not a local disposable database/);
  await assert.rejects(verifyDisposableDatabase(client({ ...LOCAL_ROW, role: "postgres", superuser: true }), LOCAL_PROFILE, RUN), /role other than/);
  await assert.rejects(verifyDisposableDatabase(client({ ...LOCAL_ROW, superuser: true }), LOCAL_PROFILE, RUN), /not be a superuser/);
  await assert.rejects(verifyDisposableDatabase(client({ ...LOCAL_ROW, timeline: "abc" }), LOCAL_PROFILE, RUN), /Neon timeline/);
  await assert.rejects(verifyDisposableDatabase(client({ ...LOCAL_ROW, marker: disposableMarker(LOCAL_PROFILE, "fedcba9876543210") }), LOCAL_PROFILE, RUN), /disposable marker/);
  // A CI database, even a genuine one, is not this mode's database, and the other way round.
  await assert.rejects(verifyDisposableDatabase(client({ ...LOCAL_ROW, marker: disposableMarker(CI_PROFILE, RUN) }), LOCAL_PROFILE, RUN), /disposable marker/);
  await assert.rejects(verifyDisposableDatabase(client(LOCAL_ROW), CI_PROFILE, RUN), /not a CI database/);
});

test("local validation uses exactly the image and digest the CI workflow pins", () => {
  const workflow = readFileSync(join(import.meta.dirname, "..", "..", ".github", "workflows", "step-17-ci.yml"), "utf8");
  const pinned = /image:\s*(pgvector\/pgvector:\S+@sha256:[0-9a-f]{64})/.exec(workflow)?.[1];
  assert.equal(pinned, IMAGE);
});
