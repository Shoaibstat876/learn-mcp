import { builtinModules } from "node:module";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Step 11: the Durable Object tests that need no database and no network (npm run test:offline).
// They run in the Workers runtime with the real UserState class from wrangler.jsonc, on local
// Durable Object storage. The full suite (vitest.config.ts) runs them too, alongside the tests
// that need the step-11-test Neon branch.
//
// Nothing here reaches Neon: the two Hyperdrive bindings get a local address that is never
// connected to (the tests below don't touch business data), only so the Worker can start.
const NEVER_CONNECTED = "postgresql://offline:offline@127.0.0.1:9/offline?sslmode=disable";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = NEVER_CONNECTED;
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = NEVER_CONNECTED;

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      remoteBindings: false,
      miniflare: {
        bindings: {
          BETTER_AUTH_URL: "http://localhost",
          // A fixed value for local tests only. It protects nothing real.
          BETTER_AUTH_SECRET: "test-only-value-not-used-anywhere-else-0123456789",
          AUTH_RATE_LIMIT: "off",
          EMBEDDER: "test",
        },
      },
    }),
  ],
  test: {
    include: ["test/state/**/*.test.ts"],
    // The Worker's main module imports pg (never connected here). As in vitest.config.ts, pg is
    // bundled first, because the Workers test runtime can't load its CommonJS files one by one.
    deps: {
      optimizer: {
        ssr: { enabled: true, include: ["pg"], rolldownOptions: { external: [...builtinModules, /^node:/, /^cloudflare:/] } },
      },
    },
    testTimeout: 30_000,
  },
});
