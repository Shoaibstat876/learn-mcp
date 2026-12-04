import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime, using the same wrangler config as the deployed Worker.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  // The first test in each file also pays the Workers runtime's cold start (about 5 s on this
  // machine), which can pass Vitest's 5 s default. A broken assertion still fails at once.
  test: { testTimeout: 20_000 },
});
