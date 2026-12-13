// Step 17: the disposable Postgres (pgvector image) that the database suite, the cross-tenant
// suite included, runs against instead of Neon. Two modes, each opt-in and each failing closed:
//
//   ci-disposable     GitHub Actions: the workflow's service container, one per CI run.
//   local-disposable  This machine: a Docker container that scripts/local-db.ts creates for one
//                     validation run, on its own port, with its own role and database names. It
//                     exists so the suite can be verified locally WITHOUT pretending to be GitHub
//                     Actions: it refuses to run on a CI runner, and CI mode refuses to run off one.
//
// Neither is ever a Neon branch, and neither reads a credential file. The database suite DROPS
// tables, so every check below must pass before a connection string is handed out, and the
// database must then identify itself (verifyDisposableDatabase) before anything is changed:
//
//   1. explicit mode:   STOCKROOM_DB_TARGET_MODE set to exactly one of the two modes
//   2. right runner:    ci: CI=true, GITHUB_ACTIONS=true and a numeric GITHUB_RUN_ID
//                       local: NOT a CI runner, and a 16-hex-digit STOCKROOM_LOCAL_RUN_ID
//   3. no other target: no Neon or live variable in the environment, no .env.dev/.env.test/.env.live
//                       file in the step folder (an ambiguous set-up is refused, never resolved)
//   4. loopback only:   both URLs on 127.0.0.1 or localhost, on the mode's own explicit port
//   5. fixed names:     the mode's own two databases and owner role
//   6. both checked:    each URL is validated on its own, then the pair (same server, two databases)
//   7. after connect:   the database says it is one of those two, signed in as that role, not a
//                       superuser, not Neon, and carries this run's marker comment (written when the
//                       disposable server was set up, with this run's id)
//
// Without the mode variable none of this is active: the Neon test branch path in targets.ts runs
// exactly as before, timeline check included.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";

export const CI_MODE_VARIABLE = "STOCKROOM_DB_TARGET_MODE";

export interface DisposableProfile {
  readonly mode: "ci-disposable" | "local-disposable";
  readonly ownerRole: string;
  readonly databases: { readonly shared: string; readonly enterprise: string };
  readonly port: string;
  readonly markerPrefix: string;
  readonly env: { readonly shared: string; readonly enterprise: string; readonly connectorPassword: string };
}

export const CI_PROFILE: DisposableProfile = {
  mode: "ci-disposable",
  ownerRole: "stockroom_ci_owner",
  databases: { shared: "stockroom_ci", enterprise: "stockroom_ci_enterprise" },
  port: "5432",
  markerPrefix: "stockroom-ci-disposable",
  env: { shared: "CI_DATABASE_URL", enterprise: "CI_ENTERPRISE_DATABASE_URL", connectorPassword: "CI_CONNECTOR_PASSWORD" },
};

export const LOCAL_PROFILE: DisposableProfile = {
  mode: "local-disposable",
  ownerRole: "stockroom_local_owner",
  databases: { shared: "stockroom_local", enterprise: "stockroom_local_enterprise" },
  // Not 5432: never the port of a Postgres someone already runs on this machine.
  port: "55432",
  markerPrefix: "stockroom-local-disposable",
  env: { shared: "STOCKROOM_LOCAL_DATABASE_URL", enterprise: "STOCKROOM_LOCAL_ENTERPRISE_DATABASE_URL", connectorPassword: "STOCKROOM_LOCAL_CONNECTOR_PASSWORD" },
};

// Kept for the CI workflow and its tests.
export const CI_MODE = CI_PROFILE.mode;
export const CI_OWNER_ROLE = CI_PROFILE.ownerRole;
export const CI_DATABASES = CI_PROFILE.databases;
export const CI_PORT = CI_PROFILE.port;
export const LOCAL_RUN_ID_VARIABLE = "STOCKROOM_LOCAL_RUN_ID";

const LOOPBACK = new Set(["127.0.0.1", "localhost"]);
/** The marker written with COMMENT ON DATABASE when the disposable server is set up, for this run only. */
export const disposableMarker = (profile: DisposableProfile, runId: string) => `${profile.markerPrefix} run=${runId}`;
export const ciMarker = (runId: string) => disposableMarker(CI_PROFILE, runId);

/** Variables that belong to a Neon branch. Any of them in a disposable run means a mixed set-up: refused. */
const FOREIGN_VARIABLES = [
  "DATABASE_URL",
  "DEV_DATABASE_URL", "DEV_ENTERPRISE_DATABASE_URL", "DEV_NEON_TIMELINE_ID",
  "TEST_DATABASE_URL", "TEST_ENTERPRISE_DATABASE_URL", "TEST_NEON_TIMELINE_ID",
  "LIVE_DATABASE_URL", "LIVE_ENTERPRISE_DATABASE_URL", "LIVE_NEON_TIMELINE_ID",
];
const CREDENTIAL_FILES = [".env.dev", ".env.test", ".env.live"];
const SAFE_PASSWORD = /^[A-Za-z0-9_-]{43}$/;

export type Env = Readonly<Record<string, string | undefined>>;

export interface DisposableDatabaseConfig {
  readonly profile: DisposableProfile;
  readonly shared: string;
  readonly enterprise: string;
  readonly connectorPassword: string;
  readonly runId: string;
}
export type CiDatabaseConfig = DisposableDatabaseConfig;

/**
 * The disposable profile asked for, or null when the variable is unset. Any other value is
 * refused, not ignored, so a typo can never silently fall back to Neon.
 */
export function disposableProfile(env: Env = process.env): DisposableProfile | null {
  const mode = env[CI_MODE_VARIABLE];
  if (mode === undefined || mode === "") return null;
  if (mode === CI_PROFILE.mode) return CI_PROFILE;
  if (mode === LOCAL_PROFILE.mode) return LOCAL_PROFILE;
  throw new Error(`Refusing: ${CI_MODE_VARIABLE} is set to an unknown mode. The modes are ${CI_PROFILE.mode} and ${LOCAL_PROFILE.mode}.`);
}

/** True when either disposable mode was asked for: the caller must then use the disposable path. */
export function isDisposableMode(env: Env = process.env): boolean {
  return disposableProfile(env) !== null;
}

/** True only for the CI mode. */
export function isCiDisposableMode(env: Env = process.env): boolean {
  return disposableProfile(env) === CI_PROFILE;
}

/** True on any CI runner. A CI run must never fall back to a credential file. */
export function isCiRunner(env: Env = process.env): boolean {
  return env.CI === "true" || env.GITHUB_ACTIONS === "true";
}

function checkUrl(profile: DisposableProfile, name: string, value: string | undefined, database: string): URL {
  if (value === undefined || value === "") throw new Error(`Refusing: ${name} is not set.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Refusing: ${name} is not a URL.`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error(`Refusing: ${name} is not a postgres URL.`);
  if (!LOOPBACK.has(url.hostname)) throw new Error(`Refusing: ${name} is not on the loopback (127.0.0.1 or localhost).`);
  if (url.port !== profile.port) throw new Error(`Refusing: ${name} must name port ${profile.port} explicitly.`);
  if (decodeURIComponent(url.username) !== profile.ownerRole) throw new Error(`Refusing: ${name} must sign in as ${profile.ownerRole}.`);
  if (url.password === "") throw new Error(`Refusing: ${name} has no password.`);
  if (url.pathname !== `/${database}`) throw new Error(`Refusing: ${name} must name the database ${database}.`);
  for (const key of url.searchParams.keys()) {
    if (key !== "sslmode") throw new Error(`Refusing: ${name} has an unexpected parameter.`);
  }
  return url;
}

/** The run id, after the mode's runner rule (check 2). */
function runIdFor(profile: DisposableProfile, env: Env): string {
  if (profile === CI_PROFILE) {
    if (env.CI !== "true" || env.GITHUB_ACTIONS !== "true") {
      throw new Error("Refusing: CI disposable mode runs only on a GitHub Actions runner (CI=true and GITHUB_ACTIONS=true).");
    }
    const runId = env.GITHUB_RUN_ID ?? "";
    if (!/^[0-9]{1,20}$/.test(runId)) throw new Error("Refusing: GITHUB_RUN_ID is missing or not numeric.");
    return runId;
  }
  if (isCiRunner(env)) throw new Error("Refusing: local disposable mode never runs on a CI runner; CI uses ci-disposable.");
  const runId = env[LOCAL_RUN_ID_VARIABLE] ?? "";
  if (!/^[0-9a-f]{16}$/.test(runId)) throw new Error(`Refusing: ${LOCAL_RUN_ID_VARIABLE} is missing or not 16 lowercase hex digits.`);
  return runId;
}

/**
 * Every check that can run before connecting, for whichever disposable mode is set. Throws with a
 * reason that names the failed check, never a value. `stepDir` is the step folder, where
 * credential files would be.
 */
export function disposableDatabaseConfig(env: Env, stepDir: string): DisposableDatabaseConfig {
  const profile = disposableProfile(env);
  if (profile === null) throw new Error(`Refusing: ${CI_MODE_VARIABLE} is not set to a disposable mode.`);
  return configFor(profile, env, stepDir);
}

/** The CI mode only: refuses unless STOCKROOM_DB_TARGET_MODE=ci-disposable. */
export function ciDatabaseConfig(env: Env, stepDir: string): CiDatabaseConfig {
  if (!isCiDisposableMode(env)) throw new Error(`Refusing: ${CI_MODE_VARIABLE}=${CI_MODE} is not set.`);
  return configFor(CI_PROFILE, env, stepDir);
}

function configFor(profile: DisposableProfile, env: Env, stepDir: string): DisposableDatabaseConfig {
  const runId = runIdFor(profile, env);
  const foreign = FOREIGN_VARIABLES.filter((name) => (env[name] ?? "") !== "");
  if (foreign.length > 0) throw new Error(`Refusing: Neon or live variables are set in ${profile.mode} mode (${foreign.join(", ")}).`);
  const files = CREDENTIAL_FILES.filter((file) => existsSync(join(stepDir, file)));
  if (files.length > 0) throw new Error(`Refusing: credential files exist next to ${profile.mode} mode (${files.join(", ")}).`);

  const shared = checkUrl(profile, profile.env.shared, env[profile.env.shared], profile.databases.shared);
  const enterprise = checkUrl(profile, profile.env.enterprise, env[profile.env.enterprise], profile.databases.enterprise);
  if (shared.host !== enterprise.host) throw new Error("Refusing: the two disposable databases must be on the same disposable server.");

  const connectorPassword = env[profile.env.connectorPassword] ?? "";
  if (!SAFE_PASSWORD.test(connectorPassword)) throw new Error(`Refusing: ${profile.env.connectorPassword} is missing or malformed (43 base64url characters).`);
  if (connectorPassword === decodeURIComponent(shared.password)) throw new Error("Refusing: the connector and owner passwords must differ.");

  // Plain TCP on the loopback: the disposable server has no certificate. Only reached after the
  // loopback check above, so no remote database can ever be used without TLS.
  shared.searchParams.set("sslmode", "disable");
  enterprise.searchParams.set("sslmode", "disable");
  return { profile, shared: shared.toString(), enterprise: enterprise.toString(), connectorPassword, runId };
}

interface IdentityRow {
  db: string;
  role: string;
  superuser: boolean | null;
  timeline: string | null;
  marker: string | null;
}

/**
 * The positive identity check after connecting, before any change: the database must say which
 * of the mode's two databases it is, the role, that it is not a superuser and not Neon, and it
 * must carry this run's marker. Returns a short hint for the log.
 */
export async function verifyDisposableDatabase(client: Pick<pg.Client, "query">, profile: DisposableProfile, runId: string): Promise<string> {
  const row = (
    await client.query<IdentityRow>(
      `SELECT current_database() AS db, current_user AS role,
              (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
              current_setting('neon.timeline_id', true) AS timeline,
              (SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()) AS marker`,
    )
  ).rows[0];
  const kind = profile === CI_PROFILE ? "CI" : "local disposable";
  if (row === undefined) throw new Error(`Refusing: the ${kind} database did not identify itself.`);
  if (row.db !== profile.databases.shared && row.db !== profile.databases.enterprise) throw new Error(`Refusing: connected to a database that is not a ${kind} database.`);
  if (row.role !== profile.ownerRole) throw new Error(`Refusing: signed in as a role other than ${profile.ownerRole}.`);
  if (row.superuser !== false) throw new Error(`Refusing: the ${kind} owner role must exist and must not be a superuser (it would bypass row-level security).`);
  if ((row.timeline ?? "") !== "") throw new Error(`Refusing: this database reports a Neon timeline; ${profile.mode} mode never touches Neon.`);
  if (row.marker !== disposableMarker(profile, runId)) throw new Error(`Refusing: the database does not carry this ${kind} run's disposable marker.`);
  return `${profile.mode} ${row.db}`;
}

/** The CI mode's check, kept for the CI tests. */
export function verifyCiDatabase(client: Pick<pg.Client, "query">, runId: string): Promise<string> {
  return verifyDisposableDatabase(client, CI_PROFILE, runId);
}
