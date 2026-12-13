import { builtinModules } from "node:module";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { isDisposableMode } from "./scripts/ci-database.ts";
import { connectorUrl } from "./scripts/connector.ts";
import { tenantDatabases } from "./scripts/targets.ts";

// Runs the tests inside the Workers runtime, using the same cloudflare.config.ts as the deployed Worker,
// with a local D1 database (migrated in test/setup.ts) for sign-in. The sales data is real
// Postgres: the step-17-test Neon branch from .env.test (git-ignored), reset and migrated by
// test/global-setup.ts before every run. A mock could not catch a wrong SQL statement.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  // Refuses if .env.test is missing, points at the same branch as live, or its dedicated database
  // is not on the same branch as its shared one.
  const [shared, enterprise] = tenantDatabases("test");
  if (shared === undefined || enterprise === undefined) throw new Error(".env.test must list both tenant databases.");
  const testDatabase = shared.connectionString;
  // The Worker's HYPERDRIVE binding, locally: a direct connection to step-17-test as the
  // connector role (the same role Hyperdrive uses in production). The password is created in
  // .env.test once and set on the branch by the migration runner in test/global-setup.ts.
  // Hyperdrive's local mode expects the libpq sslmode names, so "require" here.
  const local = (connectionString: string) => {
    const url = new URL(connectorUrl(connectionString, "test"));
    // Step 17, disposable modes (CI or local): the loopback Postgres has no TLS (scripts/ci-database.ts allows it only there).
    url.searchParams.set("sslmode", isDisposableMode() ? "disable" : "require");
    return url.toString();
  };
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = local(testDatabase);
  // The dedicated tier's binding: stockroom_enterprise on the same test branch.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = local(enterprise.connectionString);
  return {
    plugins: [
      cloudflareTest({
        // Step 16: reads cloudflare.config.ts, like cf itself.
        config: true,
        // Step 08: the AI binding is never called from tests (the test embedder stands in), and no
        // binding reaches Cloudflare's servers, so tests need no network to Cloudflare and no login.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_URL: "http://localhost",
            // A fixed value for the local test database only. It protects nothing real.
            BETTER_AUTH_SECRET: "test-only-value-not-used-anywhere-else-0123456789",
          // Step 16: seals confirmations in tests only. It protects nothing real.
          REQUEST_STATE_HMAC_KEY: "test-only-confirmation-key-not-used-anywhere-else-0123456789",
            // Test requests carry no client address, so they would all share one rate-limit
            // bucket. test/auth-security.test.ts checks rate limiting with its own instance.
            AUTH_RATE_LIMIT: "off",
            // Step 08: the deterministic test embedder instead of bge-m3 on Workers AI.
            EMBEDDER: "test",
            // Owner access for test set-up and the query check only; the tools never see it.
            TEST_OWNER_DATABASE_URL: testDatabase,
            TEST_OWNER_ENTERPRISE_DATABASE_URL: enterprise.connectionString,
          },
        },
      }),
    ],
    test: {
      // test-node/ holds the migration runner's own tests, which run in Node (npm test runs both).
      include: ["test/**/*.test.ts"],
      // Step 12: these files test what happens when the database CANNOT be reached, so they run only
      // in vitest.offline.config.ts, where Hyperdrive points at an address nothing listens on (npm test
      // runs that configuration too). Here the database answers, which is not the case they check.
      exclude: ["test/offline/**", "test/state/import-watch.test.ts", "test/state/events-state.test.ts"],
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
      // beforeAll hooks sign users in and seed companies over the same far connection, so they
      // get the same budget as a test instead of Vitest's 10 s default.
      hookTimeout: 60_000,
    },
  };
});
