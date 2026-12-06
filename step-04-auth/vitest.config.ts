import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime, using the same wrangler config as the deployed Worker,
// with a local D1 database (migrated in test/setup.ts) and local KV. Nothing touches Cloudflare.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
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
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
      // The first test in each file also pays the Workers runtime's cold start (about 5 s on this
      // machine), which can pass Vitest's 5 s default. A broken assertion still fails at once.
      testTimeout: 20_000,
    },
  };
});
