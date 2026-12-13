// Which Neon branch a script talks to, and the checks before it does. Shared by migrate.ts
// and seed-company.ts. Connection strings come from git-ignored files and are never printed.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { disposableDatabaseConfig, isCiRunner, isDisposableMode, verifyDisposableDatabase, type DisposableDatabaseConfig } from "./ci-database.ts";

// Step 17: CI (and a local validation run) runs the database suite on a disposable Postgres instead
// of Neon (scripts/ci-database.ts: ci-disposable or local-disposable). Either mode is opt-in, serves
// the "test" target only, and reads no credential file. A CI runner without it never falls back to
// a credential file either: it is refused.
const STEP_DIR = join(import.meta.dirname, "..");

function ciConfig(target: Target): DisposableDatabaseConfig {
  if (target !== "test") throw new Error(`Refusing: disposable mode serves only the test target, not ${target}.`);
  return disposableDatabaseConfig(process.env, STEP_DIR);
}

export type Target = "dev" | "test" | "live";
// `timeline` is the Neon branch's timeline id, recorded once in the same git-ignored file after
// the learner confirmed the branch in the Neon Console. Unlike a host name, it cannot be
// pasted for the wrong branch by accident: the database itself reports it.
export const TARGETS: Record<Target, { file: string; key: string; enterpriseKey: string; timeline: string }> = {
  // Not .dev.vars: cf dev loads that file into the local Worker, which must never hold
  // the owner's connection string. The Worker reaches the dev branch only as the connector.
  dev: { file: ".env.dev", key: "DEV_DATABASE_URL", enterpriseKey: "DEV_ENTERPRISE_DATABASE_URL", timeline: "DEV_NEON_TIMELINE_ID" },
  test: { file: ".env.test", key: "TEST_DATABASE_URL", enterpriseKey: "TEST_ENTERPRISE_DATABASE_URL", timeline: "TEST_NEON_TIMELINE_ID" },
  live: { file: ".env.live", key: "LIVE_DATABASE_URL", enterpriseKey: "LIVE_ENTERPRISE_DATABASE_URL", timeline: "LIVE_NEON_TIMELINE_ID" },
};

export function isTarget(value: string | undefined): value is Target {
  return value !== undefined && value in TARGETS;
}

function readValue(target: Target, key: string): string | undefined {
  if (isDisposableMode()) {
    const ci = ciConfig(target);
    if (key === TARGETS.test.key) return ci.shared;
    if (key === TARGETS.test.enterpriseKey) return ci.enterprise;
    return undefined;
  }
  if (isCiRunner()) throw new Error("Refusing: a CI run reads no credential file. Set the CI disposable database mode instead.");
  const path = join(import.meta.dirname, "..", TARGETS[target].file);
  if (!existsSync(path)) return undefined;
  const line = readFileSync(path, "utf8").split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
  const value = line?.slice(key.length + 1).trim();
  return value && !value.startsWith("PASTE_") ? value : undefined;
}

function readConnectionString(target: Target): string | undefined {
  return readValue(target, TARGETS[target].key);
}

/**
 * Second identity check, after connecting: the branch Postgres says it is must be the one
 * recorded for this target. Run it before any change. Returns a short hint for the log.
 */
export async function verifyBranch(client: pg.Client, target: Target): Promise<string> {
  // Disposable modes: the database's own identity and this run's marker replace the timeline id.
  if (isDisposableMode()) {
    const config = ciConfig(target);
    return verifyDisposableDatabase(client, config.profile, config.runId);
  }
  const expected = readValue(target, TARGETS[target].timeline);
  if (!expected) throw new Error(`${TARGETS[target].file} has no ${TARGETS[target].timeline}; record the branch's timeline id first.`);
  const actual = (await client.query<{ t: string | null }>("SELECT current_setting('neon.timeline_id', true) AS t")).rows[0]?.t ?? "";
  if (actual !== expected) {
    throw new Error(`Refusing: this database reports timeline ...${actual.slice(-6)}, not the recorded ${target} timeline ...${expected.slice(-6)}.`);
  }
  return `...${actual.slice(-6)}`;
}

/** The Neon compute endpoint id (ep-...), which is different for every branch. */
function endpointOf(connectionString: string): string {
  return new URL(connectionString).hostname.split(".")[0] ?? "";
}

/** Same rule as src/db/client.ts: always verify the server's certificate. */
function strictTls(connectionString: string): string {
  // Disposable modes: the loopback-only server (checked in ci-database.ts) keeps sslmode=disable.
  if (isDisposableMode()) return connectionString;
  const url = new URL(connectionString);
  url.searchParams.set("sslmode", "verify-full");
  url.searchParams.delete("uselibpqcompat");
  return url.toString();
}

/**
 * The connection string for `target`, after the identity check: refuse if another target's
 * file points at the same Neon endpoint (a string copied for the wrong branch).
 */
export function connectTo(target: Target): { connectionString: string; endpointHint: string } {
  const connectionString = readConnectionString(target);
  if (!connectionString) throw new Error(`No connection string in ${TARGETS[target].file} (${TARGETS[target].key}).`);
  const endpoint = endpointOf(connectionString);
  // Disposable modes: disposableDatabaseConfig has already refused any other target's file or
  // variable, so there is no second credential to compare with.
  const others = isDisposableMode() ? [] : (Object.keys(TARGETS) as Target[]);
  for (const other of others) {
    if (other === target) continue;
    const otherString = readConnectionString(other);
    if (otherString && endpointOf(otherString) === endpoint) {
      throw new Error(`Refusing: ${target} and ${other} point at the same Neon endpoint. Fix the credential files.`);
    }
  }
  return { connectionString: strictTls(connectionString), endpointHint: `...${endpoint.slice(-6)}` };
}

/** The tenant databases on one branch: the shared one first, then each dedicated one. */
export interface TenantDatabase {
  /** "shared" or "enterprise": printed in logs instead of the host or the database name. */
  label: "shared" | "enterprise";
  connectionString: string;
  endpointHint: string;
}

/**
 * Every tenant database of `target`, after the identity checks. The dedicated database must be on
 * the SAME branch (same endpoint, so the same timeline) as the shared one, but a different database.
 */
export function tenantDatabases(target: Target): TenantDatabase[] {
  const shared = connectTo(target);
  const enterprise = readValue(target, TARGETS[target].enterpriseKey);
  if (!enterprise) throw new Error(`No ${TARGETS[target].enterpriseKey} in ${TARGETS[target].file}: every tenant database must be listed.`);
  const sharedUrl = new URL(shared.connectionString);
  const enterpriseUrl = new URL(enterprise);
  if (endpointOf(enterprise) !== endpointOf(shared.connectionString)) {
    throw new Error(`Refusing: ${TARGETS[target].enterpriseKey} is on another Neon endpoint than ${TARGETS[target].key}; both must be on the same branch.`);
  }
  if (enterpriseUrl.pathname === sharedUrl.pathname) {
    throw new Error(`Refusing: ${TARGETS[target].enterpriseKey} names the same database as ${TARGETS[target].key}.`);
  }
  return [
    { label: "shared", ...shared },
    { label: "enterprise", connectionString: strictTls(enterprise), endpointHint: shared.endpointHint },
  ];
}

/** Error text without anything that could identify the database host or carry a password. */
export function safeMessage(error: unknown): string {
  return (error as Error).message.replace(/postgres(ql)?:\/\/\S+/g, "[connection string]").replace(/\S*neon\.tech\S*/g, "[neon host]");
}
