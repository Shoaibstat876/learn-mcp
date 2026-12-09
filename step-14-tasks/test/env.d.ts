// Bindings that exist only in tests (set in vitest.config.ts).
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    /**
     * The step-14-test branch as its OWNER role (BYPASSRLS on Neon), for test set-up and for the
     * query check only. The Worker under test never has it: its tools use HYPERDRIVE.
     */
    TEST_OWNER_DATABASE_URL: string;
    /** The dedicated tier's database (stockroom_enterprise) on the same test branch, as its owner. */
    TEST_OWNER_ENTERPRISE_DATABASE_URL: string;
  }
}
