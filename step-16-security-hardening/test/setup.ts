import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Creates Better Auth's tables in the local test database before the tests run.
// applyD1Migrations skips migrations that were already applied.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
