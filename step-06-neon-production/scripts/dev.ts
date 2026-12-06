// npm run dev: wrangler dev, with the HYPERDRIVE binding pointed at the step-06-dev branch as
// the connector role (the role Hyperdrive uses in production). Locally there is no Hyperdrive
// pool: Wrangler connects directly with this string, which is built here from the git-ignored
// .env.dev and handed to Wrangler in its environment, never written to wrangler.jsonc.
// Run `npm run migrate:dev` once first, so the dev branch has the connector role and password.

import { spawn } from "node:child_process";
import { join } from "node:path";
import { connectorUrl } from "./connector.ts";
import { connectTo, safeMessage } from "./targets.ts";

try {
  const local = new URL(connectorUrl(connectTo("dev").connectionString, "dev"));
  local.searchParams.set("sslmode", "require"); // Hyperdrive's local mode uses libpq's names
  const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
  const child = spawn(process.execPath, [wrangler, "dev", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: local.toString() },
  });
  child.on("exit", (code) => process.exit(code ?? 0));
} catch (error) {
  console.error(`dev: ${safeMessage(error)}`);
  process.exitCode = 1;
}
