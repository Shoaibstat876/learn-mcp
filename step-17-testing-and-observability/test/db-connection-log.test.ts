import { afterEach, describe, expect, it, vi } from "vitest";
import { forEnvelope } from "../src/db/tenant-db";
import { SHARED_PLACEMENT } from "../src/tenant";
import { defaultUser } from "./mcp";

// Step 17 (D1): closing a connection on the Workers runtime makes pg-cloudflare's read loop report
// "This socket has been closed" as a client 'error' event. Logged, that was one "postgres connection
// error" line for EVERY transaction (1,892 in one suite run), which buried any real connection error.
// src/db/tenant-db.ts now ignores the event once it has asked the client to close, and only then.

afterEach(() => vi.restoreAllMocks());

const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

describe("the tenant database's connection log", () => {
  it("logs no connection error for transactions that simply finish and close", async () => {
    const errors = vi.spyOn(console, "error");
    const user = await defaultUser();
    for (let i = 0; i < 5; i++) {
      const rows = await forEnvelope({ orgId: user.orgId }, SHARED_PLACEMENT, "read", async (db) => (await db.query<{ one: number }>("SELECT 1 AS one")).rows);
      expect(rows).toEqual([{ one: 1 }]);
    }
    // The close event arrives after the transaction's promise settles: give it time to.
    await settle();
    expect(errors.mock.calls.filter((call) => call[0] === "postgres connection error")).toEqual([]);
  });
});
