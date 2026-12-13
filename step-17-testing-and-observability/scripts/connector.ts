// The connector role's password, per branch. It lives only in the target's git-ignored
// credential file (generated there once with 256 random bits, never printed).

import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { disposableDatabaseConfig, isDisposableMode } from "./ci-database.ts";
import { TARGETS, type Target } from "./targets.ts";

export const CONNECTOR_ROLE = "app_connector";
const KEYS: Record<Target, string> = { dev: "DEV_CONNECTOR_PASSWORD", test: "TEST_CONNECTOR_PASSWORD", live: "LIVE_CONNECTOR_PASSWORD" };
// base64url of 32 random bytes: 256 bits, and only URL-safe characters.
const SAFE_PASSWORD = /^[A-Za-z0-9_-]{43}$/;

function filePath(target: Target): string {
  return join(import.meta.dirname, "..", TARGETS[target].file);
}

/** The target's connector password, created and saved in its credential file if missing. */
export function connectorPassword(target: Target): string {
  // Step 17, disposable modes (CI or local): the run's own random password from the environment (scripts/ci-database.ts
  // checks it); nothing is read from or written to a file.
  if (isDisposableMode()) {
    if (target !== "test") throw new Error(`Refusing: disposable mode serves only the test target, not ${target}.`);
    return disposableDatabaseConfig(process.env, join(import.meta.dirname, "..")).connectorPassword;
  }
  const key = KEYS[target];
  const text = readFileSync(filePath(target), "utf8");
  const line = text.split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
  const existing = line?.slice(key.length + 1).trim();
  if (existing && SAFE_PASSWORD.test(existing)) return existing;
  if (existing) throw new Error(`${TARGETS[target].file} has a malformed ${key}. Delete that line to generate a new one.`);
  const created = randomBytes(32).toString("base64url");
  appendFileSync(filePath(target), `${text.endsWith("\n") ? "" : "\n"}${key}=${created}\n`);
  return created;
}

/**
 * Sets the connector role's password on the connected branch. Call after the migrations.
 * Neon passes ALTER ROLE ... PASSWORD to its control plane, which accepts only a plaintext
 * password (a pre-hashed SCRAM verifier is refused), so the password travels over the TLS
 * connection. It is never printed, and the error handler in migrate.ts hides SQL text.
 */
export async function applyConnectorPassword(client: pg.Client, target: Target): Promise<boolean> {
  const exists = (await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [CONNECTOR_ROLE])).rowCount === 1;
  if (!exists) return false;
  const password = connectorPassword(target);
  // ALTER ROLE takes no bind parameters. The password is base64url only (checked again here),
  // so it cannot end the quoted literal.
  if (!SAFE_PASSWORD.test(password)) throw new Error("malformed connector password");
  await client.query(`ALTER ROLE ${CONNECTOR_ROLE} PASSWORD '${password}'`);
  return true;
}

/** The owner's connection string with the connector role's name and password instead. */
export function connectorUrl(ownerConnectionString: string, target: Target): string {
  const url = new URL(ownerConnectionString);
  url.username = CONNECTOR_ROLE;
  url.password = connectorPassword(target);
  return url.toString();
}
