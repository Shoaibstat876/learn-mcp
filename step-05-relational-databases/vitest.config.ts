import { builtinModules } from "node:module";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { connectTo } from "./scripts/targets.ts";

// Runs the tests inside the Workers runtime, using the same wrangler config as the deployed Worker,
// with a local D1 database (migrated in test/setup.ts) for sign-in. The sales data is real
// Postgres: the step-05-test Neon branch from .env.test (git-ignored), reset and migrated by
// test/global-setup.ts before every run. A mock could not catch a wrong SQL statement.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  // Refuses if .env.test is missing or points at the same branch as dev or live.
  const testDatabase = connectTo("test").connectionString;
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_URL: "http://localhost",
            // A fixed value for the local test database only. It protects nothing real.
            BETTER_AUTH_SECRET: "test-only-value-not-used-anywhere-else-0123456789",
            // Test requests carry no client address, so they would all share one rate-limit
            // bucket. test/auth-security.test.ts checks rate limiting with its own instance.
            AUTH_RATE_LIMIT: "off",
            // The tools read DATABASE_URL, so in tests they query the step-05-test branch.
            DATABASE_URL: testDatabase,
          },
        },
      }),
    ],
    test: {
      // test-node/ holds the migration runner's own tests, which run in Node (npm test runs both).
      include: ["test/**/*.test.ts"],
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/setup.ts"],
      // pg is CommonJS that requires its own files at run time, which the Workers test runtime
      // cannot load one by one. Bundling it first is Cloudflare's documented fix.
      // Node built-ins (util, events, net, tls) stay as imports, which the Workers runtime provides
      // (Node.js compatibility is on by default); cloudflare:sockets, pg's Workers transport, too.
      deps: {
        optimizer: {
          ssr: { enabled: true, include: ["pg"], rolldownOptions: { external: [...builtinModules, /^node:/, /^cloudflare:/] } },
        },
      },
      // The first test in each file also pays the Workers runtime's cold start (about 5 s on this
      // machine), and each tool call opens a TLS connection to Neon (US East 2, far from this
      // machine). A broken assertion still fails at once.
      testTimeout: 60_000,
    },
  };
});
