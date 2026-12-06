// npm run dev: wrangler dev, with both Hyperdrive bindings pointed at the step-07-test branch as
// the connector role (the role Hyperdrive uses in production). Step 07 has no dev branch (the Neon
// Free plan's 10-branch limit), so local dev shares the test branch, which `npm test` resets.
// Locally there is no Hyperdrive pool: Wrangler connects directly with these strings, which are
// built here from the git-ignored .env.test and handed to Wrangler in its environment, never
// written to wrangler.jsonc. Run `npm run migrate:test` once first.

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
  const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
  const child = spawn(process.execPath, [wrangler, "dev", ...process.argv.slice(2)], {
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
