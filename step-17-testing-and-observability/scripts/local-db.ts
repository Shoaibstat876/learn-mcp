// Step 17: a disposable local Postgres (the same pgvector image and digest as CI) for running the
// database suite on this machine, in local-disposable mode (scripts/ci-database.ts). It never
// touches Neon, another container, a volume or a credential file.
//
//   node scripts/local-db.ts up                  create the container and its two databases
//   node scripts/local-db.ts run -- <command>    run a command against it (e.g. npm run test:db:ci)
//   node scripts/local-db.ts status              show the container's verified identity
//   node scripts/local-db.ts down                remove that container, and only it
//
// Safety:
//   - one container, found by its labels and name, and re-verified before every use: the pinned
//     image digest, running, published on 127.0.0.1:55432 only, data on tmpfs (no volume);
//   - its databases carry the marker "stockroom-local-disposable run=<id>" for this container's
//     own random id, which the test guards check after connecting;
//   - passwords are random and live only in memory: the server's superuser password reaches
//     Docker through an inherited variable (never a command-line value) and is used only inside the
//     container over its local socket; the owner's is reset for every `run`; the connector's is new
//     for every `run`. None is printed or written to disk.

import { randomBytes } from "node:crypto";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { LOCAL_PROFILE, LOCAL_RUN_ID_VARIABLE, CI_MODE_VARIABLE, disposableMarker } from "./ci-database.ts";

export const IMAGE = "pgvector/pgvector:0.8.2-pg17@sha256:feb68f4f15446397d8cac7f4fe48fe4586de83160d1fc48b46283312d1a33966";
export const IMAGE_ID = "sha256:feb68f4f15446397d8cac7f4fe48fe4586de83160d1fc48b46283312d1a33966";
export const LABEL = "io.aurex.step17.disposable-db";
export const RUN_LABEL = "io.aurex.step17.run";
export const NAME_PREFIX = "stockroom-step17-d1-";

const FOREIGN = /^(DATABASE_URL|(DEV|TEST|LIVE)_(ENTERPRISE_)?DATABASE_URL|(DEV|TEST|LIVE)_NEON_TIMELINE_ID|CI_DATABASE_URL|CI_ENTERPRISE_DATABASE_URL|CI_CONNECTOR_PASSWORD)$/;

function docker(args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}): SpawnSyncReturns<string> {
  return spawnSync("docker", args, { encoding: "utf8", input: options.input, env: options.env ?? process.env, maxBuffer: 16 * 1024 * 1024 });
}

function must(result: SpawnSyncReturns<string>, what: string): string {
  if (result.status !== 0) throw new Error(`${what} failed (exit ${result.status}): ${(result.stderr || result.stdout || "").trim().slice(0, 300)}`);
  return result.stdout.trim();
}

/** psql inside the container, as the image's superuser over the local socket; SQL on stdin. */
function psql(container: string, sql: string, database = "postgres"): string {
  return must(docker(["exec", "-i", container, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-t", "-A", "-U", "postgres", "-d", database], { input: sql }), "psql");
}

export interface Verified {
  id: string;
  name: string;
  runId: string;
}

/** Finds the one labelled container and checks every identity property. Throws on anything else. */
export function verifiedContainer(): Verified {
  const ids = must(docker(["ps", "-a", "--filter", `label=${LABEL}=true`, "--format", "{{.ID}}"]), "docker ps").split(/\s+/).filter(Boolean);
  if (ids.length === 0) throw new Error("No Step 17 disposable container exists. Run: node scripts/local-db.ts up");
  if (ids.length > 1) throw new Error(`Refusing: ${ids.length} Step 17 disposable containers exist; expected exactly one.`);
  const info = JSON.parse(must(docker(["inspect", ids[0] as string]), "docker inspect"))[0];
  const runId: string = info.Config.Labels?.[RUN_LABEL] ?? "";
  const name: string = String(info.Name).replace(/^\//, "");
  if (!/^[0-9a-f]{16}$/.test(runId)) throw new Error("Refusing: the container has no valid run label.");
  if (name !== `${NAME_PREFIX}${runId}`) throw new Error("Refusing: the container's name does not match its run label.");
  if (info.Image !== IMAGE_ID) throw new Error("Refusing: the container does not run the pinned pgvector image.");
  if (info.State?.Running !== true) throw new Error("Refusing: the container is not running.");
  const bindings = info.HostConfig?.PortBindings ?? {};
  const ports = Object.entries(bindings) as [string, { HostIp: string; HostPort: string }[]][];
  if (ports.length !== 1 || ports[0]?.[0] !== "5432/tcp" || ports[0][1].length !== 1 || ports[0][1][0]?.HostIp !== "127.0.0.1" || ports[0][1][0]?.HostPort !== LOCAL_PROFILE.port) {
    throw new Error(`Refusing: the container must publish only 5432 on 127.0.0.1:${LOCAL_PROFILE.port}.`);
  }
  const mounts = (info.Mounts ?? []) as unknown[];
  const tmpfs = info.HostConfig?.Tmpfs ?? {};
  if (mounts.length !== 0 || !("/var/lib/postgresql/data" in tmpfs)) throw new Error("Refusing: the container must keep its data on tmpfs, with no volume or bind mount.");
  // The databases must carry this container's own marker.
  const marker = disposableMarker(LOCAL_PROFILE, runId);
  const comments = psql(info.Id, `SELECT datname || '=' || coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname IN ('${LOCAL_PROFILE.databases.shared}', '${LOCAL_PROFILE.databases.enterprise}') ORDER BY datname;`);
  const expected = [LOCAL_PROFILE.databases.shared, LOCAL_PROFILE.databases.enterprise].sort().map((db) => `${db}=${marker}`).join("\n");
  if (comments !== expected) throw new Error("Refusing: the container's databases do not carry its own disposable marker.");
  return { id: info.Id as string, name, runId };
}

function up(): void {
  const existing = must(docker(["ps", "-a", "--filter", `label=${LABEL}=true`, "--format", "{{.ID}}"]), "docker ps");
  if (existing !== "") throw new Error("Refusing: a Step 17 disposable container already exists. Use it, or run `down` first.");
  const runId = randomBytes(8).toString("hex");
  const name = `${NAME_PREFIX}${runId}`;
  // The superuser password goes to Docker as an inherited variable (`-e POSTGRES_PASSWORD` with no
  // value), so it is in no process's command line.
  const env = { ...process.env, POSTGRES_PASSWORD: randomBytes(32).toString("hex") };
  must(
    docker(
      ["run", "-d", "--name", name, "--label", `${LABEL}=true`, "--label", `${RUN_LABEL}=${runId}`, "-e", "POSTGRES_PASSWORD",
        "-p", `127.0.0.1:${LOCAL_PROFILE.port}:5432`, "--tmpfs", "/var/lib/postgresql/data:rw", "--shm-size", "256m", IMAGE],
      { env },
    ),
    "docker run",
  );
  // Ready only when the real server accepts TCP: during initialisation a temporary server listens
  // on the socket alone, and SQL sent to it would be lost when it restarts.
  const deadline = Date.now() + 90_000;
  while (docker(["exec", name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres"]).status !== 0) {
    if (Date.now() > deadline) throw new Error("The disposable Postgres did not become ready within 90 s.");
    spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 1000)"]);
  }
  const marker = disposableMarker(LOCAL_PROFILE, runId);
  const { ownerRole, databases } = LOCAL_PROFILE;
  // Like Neon's owner role and the CI one: not a superuser, but may create roles and databases and
  // bypasses RLS as an owner does. The app's own connector role (migration 0005) gets none of these.
  // Its password is set by `run`, so until then it cannot sign in at all.
  psql(name, [
    `CREATE ROLE ${ownerRole} LOGIN CREATEROLE CREATEDB BYPASSRLS;`,
    `CREATE DATABASE ${databases.shared} OWNER ${ownerRole};`,
    `CREATE DATABASE ${databases.enterprise} OWNER ${ownerRole};`,
    `COMMENT ON DATABASE ${databases.shared} IS '${marker}';`,
    `COMMENT ON DATABASE ${databases.enterprise} IS '${marker}';`,
  ].join("\n"));
  for (const database of [databases.shared, databases.enterprise]) psql(name, "CREATE EXTENSION IF NOT EXISTS vector;", database);
  const verified = verifiedContainer();
  console.log(`disposable Postgres ready: container ${verified.name} (${verified.id.slice(0, 12)}), 127.0.0.1:${LOCAL_PROFILE.port}, run ${verified.runId}`);
}

function run(command: string[]): number {
  if (command.length === 0) throw new Error("Usage: node scripts/local-db.ts run -- <command> [args...]");
  const container = verifiedContainer();
  const ownerPassword = randomBytes(32).toString("hex");
  const connectorPassword = randomBytes(32).toString("base64url");
  // Hex only, so it cannot end the quoted literal. Sent on stdin, never on a command line.
  psql(container.id, `ALTER ROLE ${LOCAL_PROFILE.ownerRole} PASSWORD '${ownerPassword}';`);
  const base = `postgresql://${LOCAL_PROFILE.ownerRole}:${ownerPassword}@127.0.0.1:${LOCAL_PROFILE.port}`;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!FOREIGN.test(key)) env[key] = value;
  Object.assign(env, {
    [CI_MODE_VARIABLE]: LOCAL_PROFILE.mode,
    [LOCAL_RUN_ID_VARIABLE]: container.runId,
    [LOCAL_PROFILE.env.shared]: `${base}/${LOCAL_PROFILE.databases.shared}`,
    [LOCAL_PROFILE.env.enterprise]: `${base}/${LOCAL_PROFILE.databases.enterprise}`,
    [LOCAL_PROFILE.env.connectorPassword]: connectorPassword,
  });
  console.log(`running against ${container.name} (local-disposable, run ${container.runId}): ${command.join(" ")}`);
  // Windows needs a shell to start npm (a .cmd file), and a shell joins arguments as they are, so
  // each one is quoted here: paths in this project contain spaces.
  const quote = (arg: string) => (/[\s"&|<>^]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);
  const child =
    process.platform === "win32"
      ? spawnSync(command.map(quote).join(" "), { stdio: "inherit", env, shell: true })
      : spawnSync(command[0] as string, command.slice(1), { stdio: "inherit", env });
  return child.status ?? 1;
}

function down(): void {
  const container = verifiedContainer();
  must(docker(["rm", "-f", "-v", container.id]), "docker rm");
  console.log(`removed ${container.name} (${container.id.slice(0, 12)}) and its anonymous volumes, if any`);
}

if (import.meta.main) {
  const [verb, ...rest] = process.argv.slice(2);
  try {
    if (verb === "up") up();
    else if (verb === "status") {
      const v = verifiedContainer();
      console.log(`verified: ${v.name} (${v.id.slice(0, 12)}), image ${IMAGE_ID.slice(0, 19)}…, 127.0.0.1:${LOCAL_PROFILE.port}, tmpfs data, marker run=${v.runId}`);
    } else if (verb === "run") process.exitCode = run(rest[0] === "--" ? rest.slice(1) : rest);
    else if (verb === "down") down();
    else throw new Error("Usage: node scripts/local-db.ts up | status | run -- <command> | down");
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 2;
  }
}
