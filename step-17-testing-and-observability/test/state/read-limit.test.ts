import { runInDurableObject } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import { SCOPE_READ, SCOPE_WRITE } from "../../src/auth/scopes";
import { createServer } from "../../src/server";
import { READ_LIMITED_CODE } from "../../src/state/rate-limit";
import { READ_LIMIT, READ_WINDOW_MS, slideWindow, userStateFor, WRITE_LIMIT, type UserState } from "../../src/state/user-state";
import { withTenant, type Tenant } from "../../src/tenant";

// Step 16: the per-user read limit (120 reads per minute), in the real UserState Durable Object on
// local storage. No database: the MCP cases below are refused by the limit before any query runs.

let n = 0;
const fresh = () => ({ orgId: "readOrg1", userId: `reader${++n}` });

/** Moves every stored read (or write) time back by `ms`, as if that much time had passed. */
async function age(owner: { orgId: string; userId: string }, key: "reads" | "writes", ms: number) {
  await runInDurableObject(userStateFor(owner), async (_: UserState, state) => {
    const log = (await state.storage.get<number[]>(key)) ?? [];
    await state.storage.put(key, log.map((t) => t - ms));
  });
}

async function takeReads(owner: { orgId: string; userId: string }, count: number) {
  const stub = userStateFor(owner);
  const results = [];
  for (let i = 0; i < count; i++) results.push(await stub.takeReadSlot());
  return results;
}

describe("read limit: the window (pure function)", () => {
  it("allows the 120th read in a window and refuses the 121st", () => {
    let log: number[] = [];
    const start = 1_000_000;
    for (let i = 0; i < READ_LIMIT; i++) {
      const r = slideWindow(log, start + i, READ_LIMIT, READ_WINDOW_MS);
      expect(r.slot.allowed).toBe(true);
      log = r.log;
    }
    const refused = slideWindow(log, start + READ_LIMIT, READ_LIMIT, READ_WINDOW_MS);
    expect(refused.slot).toEqual({ allowed: false, retryAfterSeconds: 60 });
    // The oldest read leaves the window exactly one minute after it was made.
    expect(slideWindow(log, start + READ_WINDOW_MS - 1, READ_LIMIT, READ_WINDOW_MS).slot.allowed).toBe(false);
    expect(slideWindow(log, start + READ_WINDOW_MS, READ_LIMIT, READ_WINDOW_MS).slot.allowed).toBe(true);
  });
});

describe("read limit: in the user's UserState object", () => {
  it(`the limit is ${READ_LIMIT} reads per minute; writes keep their own limit of ${WRITE_LIMIT}`, () => {
    expect(READ_LIMIT).toBe(120);
    expect(READ_WINDOW_MS).toBe(60_000);
    expect(WRITE_LIMIT).toBe(20);
  });

  it("the 120th read succeeds and the 121st is refused with a retry time", async () => {
    const owner = fresh();
    const results = await takeReads(owner, READ_LIMIT + 1);
    expect(results.slice(0, READ_LIMIT).every((r) => r.allowed)).toBe(true);
    expect(results[READ_LIMIT - 1]).toEqual({ allowed: true, remaining: 0 });
    const last = results[READ_LIMIT];
    expect(last?.allowed).toBe(false);
    if (last?.allowed === false) expect(last.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("the allowance resets once the window has passed", async () => {
    const owner = fresh();
    await takeReads(owner, READ_LIMIT);
    expect((await userStateFor(owner).takeReadSlot()).allowed).toBe(false);
    await age(owner, "reads", READ_WINDOW_MS + 1000);
    const after = await takeReads(owner, READ_LIMIT);
    expect(after.every((r) => r.allowed)).toBe(true);
  });

  it("is exact under concurrency: exactly 120 of 150 simultaneous reads get through", async () => {
    const stub = userStateFor(fresh());
    const results = await Promise.all(Array.from({ length: 150 }, () => stub.takeReadSlot()));
    expect(results.filter((r) => r.allowed)).toHaveLength(READ_LIMIT);
  });

  it("read and write counters are independent", async () => {
    // Reads used up: writes still work.
    const reader = fresh();
    await takeReads(reader, READ_LIMIT);
    expect((await userStateFor(reader).takeReadSlot()).allowed).toBe(false);
    expect((await userStateFor(reader).takeWriteSlot()).allowed).toBe(true);
    // Writes used up: reads still work, and writes never used a read slot.
    const writer = fresh();
    for (let i = 0; i < WRITE_LIMIT; i++) await userStateFor(writer).takeWriteSlot();
    expect((await userStateFor(writer).takeWriteSlot()).allowed).toBe(false);
    const reads = await takeReads(writer, READ_LIMIT);
    expect(reads.every((r) => r.allowed)).toBe(true);
  });

  it("is per user: another user, and the same user id in another company, are unaffected", async () => {
    const owner = fresh();
    await takeReads(owner, READ_LIMIT);
    expect((await userStateFor(owner).takeReadSlot()).allowed).toBe(false);
    expect((await userStateFor(fresh()).takeReadSlot()).allowed).toBe(true);
    expect((await userStateFor({ orgId: "readOrg2", userId: owner.userId }).takeReadSlot()).allowed).toBe(true);
  });

  it("sets the alarm so an idle object's read log is cleaned up", async () => {
    const owner = fresh();
    await userStateFor(owner).takeReadSlot();
    const alarm = await runInDurableObject(userStateFor(owner), (_: UserState, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });
});

describe("read limit: through /mcp (stand-in tenant)", () => {
  const handler = createMcpHandler(createServer, { route: "/mcp" });
  let id = 1;

  async function call(tenant: Tenant, method: string, params: Record<string, unknown>) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      Host: "localhost",
    };
    if (typeof params.name === "string") headers["Mcp-Name"] = params.name;
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-17-read-limit", version: "0.1.0" },
      "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
    };
    const response = await handler.fetch(
      new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params: { ...params, _meta: meta } }) }),
      { authInfo: withTenant({ token: "offline-stand-in", clientId: "offline", scopes: [SCOPE_READ, SCOPE_WRITE] }, tenant) } as Parameters<typeof handler.fetch>[1],
    );
    const text = await response.text();
    const data = (response.headers.get("content-type") ?? "").includes("text/event-stream")
      ? (text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).at(-1) ?? "{}")
      : text || "{}";
    return { status: response.status, body: JSON.parse(data) as { result?: { isError?: boolean; content?: { text?: string }[] }; error?: { code: number; message: string } } };
  }

  async function exhaust(owner: { orgId: string; userId: string }) {
    await runInDurableObject(userStateFor(owner), async (_: UserState, state) => {
      const now = Date.now();
      await state.storage.put("reads", Array.from({ length: READ_LIMIT }, () => now));
    });
  }

  const tenantFor = (owner: { orgId: string; userId: string }): Tenant => ({ ...owner, role: "member", tier: "shared", database: "HYPERDRIVE", requestId: `req-${owner.userId}` });

  it("a read tool over the limit answers with a clear error, before touching the database", async () => {
    const owner = fresh();
    await exhaust(owner);
    const r = await call(tenantFor(owner), "tools/call", { name: "describe_schema", arguments: {} });
    expect(r.status).toBe(200);
    expect(r.body.result?.isError).toBe(true);
    expect(r.body.result?.content?.[0]?.text).toContain(`at most ${READ_LIMIT} reads per minute`);
  });

  it("events/list over the limit answers the read-limit protocol error", async () => {
    const owner = fresh();
    await exhaust(owner);
    const r = await call(tenantFor(owner), "events/list", {});
    expect(r.body.error?.code).toBe(READ_LIMITED_CODE);
    expect(r.body.error?.message).toContain(`at most ${READ_LIMIT} reads per minute`);
  });

  it("a read tool call takes exactly one read slot", async () => {
    const owner = fresh();
    await call(tenantFor(owner), "tools/call", { name: "view_draft", arguments: {} });
    const stored = await runInDurableObject(userStateFor(owner), (_: UserState, state) => state.storage.get<number[]>("reads"));
    expect(stored).toHaveLength(1);
  });

  it("discovery (tools/list) takes no read slot", async () => {
    const owner = fresh();
    await call(tenantFor(owner), "tools/list", {});
    const stored = await runInDurableObject(userStateFor(owner), (_: UserState, state) => state.storage.get<number[]>("reads"));
    expect(stored).toBeUndefined();
  });
});
