// npm run dev: cf dev (Vite with Cloudflare's plugin), with both Hyperdrive bindings pointed
// at the step-16-test branch as the connector role (the role Hyperdrive uses in production).
// Step 08 has no dev branch (the Neon Free plan's 10-branch limit), so local dev shares the
// test branch, which `npm test` resets.
// Locally there is no Hyperdrive pool: the local runtime connects directly with these strings,
// which are built here from the git-ignored .env.test and handed to cf in its environment,
// never written to cloudflare.config.ts. Run `npm run migrate:test` once first.

import { spawn } from "node:child_process";
import { join } from "node:path";
import { connectorUrl } from "./connector.ts";
import { safeMessage, tenantDatabases } from "./targets.ts";

try {
  const local = (label: "shared" | "enterprise") => {
    const database = tenantDatabases("test").find((d) => d.label === label);
    if (database === undefined) throw new Error(`no ${label} database in .env.test`);
    const url = new URL(connectorUrl(database.connectionString, "test"));
    url.searchParams.set("sslmode", "require"); // Hyperdrive's local mode uses libpq's names
    return url.toString();
  };
  const cf = join(import.meta.dirname, "..", "node_modules", "cf", "bin", "cf");
  const child = spawn(process.execPath, [cf, "dev", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: {
      ...process.env,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: local("shared"),
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE: local("enterprise"),
    },
  });
  child.on("exit", (code) => process.exit(code ?? 0));
} catch (error) {
  console.error(`dev: ${safeMessage(error)}`);
  process.exitCode = 1;
}
