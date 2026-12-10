import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import { consumeBatch, handleDeadLetter, handleImportMessage, retryDelaySeconds, type ConsumerDeps, type Outcome } from "../../src/imports/consumer";
import { IMPORT_DLQ, IMPORT_QUEUE, ImportMessageSchema, type ImportMessage } from "../../src/imports/messages";
import { SHARED_PLACEMENT } from "../../src/tenant";

// Step 12: the queue consumer's decisions that need no database (npm run test:state, and CI).
// In this configuration both Hyperdrive bindings point at an address nothing listens on, so any
// message that gets as far as the database fails to connect: exactly a "database down" retry.
// The database-backed suite (test/imports/) covers recording, idempotency, isolation and
// authority at run time against the step-15-test Neon branch.

const valid = (overrides: Partial<ImportMessage> = {}): ImportMessage => ({
  v: 1,
  envelope: { orgId: "orgOffline1", userId: "userOffline1", requestId: "req-offline-1" },
  importId: "IMP-00000000000000AB",
  rows: [{ row: 1, order_ref: "", order_date: "2026-11-01", customer: "Harbor Mart", product: "Black Tea 1kg", quantity: 2 }],
  ...overrides,
});

let n = 0;
function batchOf(queue: string, bodies: unknown[], attempts = 1) {
  return createMessageBatch(
    queue,
    bodies.map((body) => {
      n += 1;
      return { id: `msg-${n}`, timestamp: new Date(), body, attempts };
    }),
  );
}

async function run(queue: string, bodies: unknown[], attempts = 1) {
  const batch = batchOf(queue, bodies, attempts);
  const ctx = createExecutionContext();
  await worker.queue(batch, env, ctx);
  return { ids: batch.messages.map((m) => m.id), result: await getQueueResult(batch, ctx) };
}

describe("the message schema", () => {
  it("accepts a well-formed message", () => {
    expect(ImportMessageSchema.safeParse(valid()).success).toBe(true);
  });

  it("refuses a message without the tenant envelope, or with an unsafe id in it", () => {
    const { envelope: _drop, ...noEnvelope } = valid();
    expect(ImportMessageSchema.safeParse(noEnvelope).success).toBe(false);
    expect(ImportMessageSchema.safeParse(valid({ envelope: { orgId: "acme:user:x", userId: "u1", requestId: "r" } })).success).toBe(false);
    expect(ImportMessageSchema.safeParse(valid({ envelope: { orgId: "acme", userId: "", requestId: "r" } })).success).toBe(false);
  });

  it("refuses more than 50 rows, an unknown version, a bad import id or a bad row", () => {
    const row = valid().rows[0] as ImportMessage["rows"][number];
    expect(ImportMessageSchema.safeParse(valid({ rows: Array.from({ length: 51 }, (_, i) => ({ ...row, row: i + 1 })) })).success).toBe(false);
    expect(ImportMessageSchema.safeParse({ ...valid(), v: 2 }).success).toBe(false);
    expect(ImportMessageSchema.safeParse(valid({ importId: "IMP-123" })).success).toBe(false);
    expect(ImportMessageSchema.safeParse(valid({ rows: [{ ...row, quantity: 0 }] })).success).toBe(false);
    expect(ImportMessageSchema.safeParse(valid({ rows: [{ ...row, order_date: "2026-13-01" }] })).success).toBe(false);
  });
});

describe("the Worker's queue() handler", () => {
  it("acknowledges a malformed message without retrying it (it would fail the same way forever)", async () => {
    const { ids, result } = await run(IMPORT_QUEUE, [{ hello: "world" }, "not json at all", valid({ envelope: { orgId: "a:b", userId: "u", requestId: "r" } })]);
    expect(result.explicitAcks.sort()).toEqual([...ids].sort());
    expect(result.retryMessages).toEqual([]);
    expect(result.retryBatch.retry).toBe(false);
  });

  it("retries a valid message when the database cannot be reached, with a delay, and never the whole batch", async () => {
    const { ids, result } = await run(IMPORT_QUEUE, [valid(), { broken: true }]);
    // The malformed one is acknowledged; only the valid one is retried, on its own.
    expect(result.explicitAcks).toEqual([ids[1]]);
    // (The local queue reports which messages were retried, not their delay: see the last describe.)
    expect(result.retryMessages.map((m) => m.msgId)).toEqual([ids[0]]);
    expect(result.retryBatch.retry).toBe(false);
  }, 30_000);

  it("routes the dead-letter queue to its own consumer: malformed is acknowledged, a database failure is retried", async () => {
    const { ids, result } = await run(IMPORT_DLQ, [valid(), 42]);
    expect(result.explicitAcks).toEqual([ids[1]]);
    expect(result.retryMessages.map((m) => m.msgId)).toEqual([ids[0]]);
  }, 30_000);

  it("processes nothing from a queue it does not know, and asks for the batch to be retried", async () => {
    const { result } = await run("learn-mcp-step-11-something-else", [valid()]);
    expect(result.explicitAcks).toEqual([]);
    expect(result.retryBatch.retry).toBe(true);
  });
});

describe("transient failures are retried, before anything is written", () => {
  const working = { async placementOf() { return SHARED_PLACEMENT; } };
  const broken = { async placementOf(): Promise<never> { throw Object.assign(new Error("down"), { code: "ECONNREFUSED" }); } };
  const admin = { async roleIn() { return "admin" as const; } };
  const d1Down = { async roleIn(): Promise<never> { throw new Error("D1_ERROR"); } };

  it("a failed company lookup (step 11's burst failure) retries instead of guessing a database", async () => {
    const deps: ConsumerDeps = { memberships: admin, placements: broken };
    expect(await handleImportMessage(valid(), deps)).toEqual({ ack: false, note: "lookup-failed" });
  });

  it("even with the company found, a message whose database can't be reached is retried, and D1 is never asked first", async () => {
    // The role is read only after the import's lock is held (here the database is unreachable, so
    // the D1 lookup, which would throw, is never reached). A failed D1 lookup inside the
    // transaction is tested against a real database in test/imports/import-flow.test.ts.
    const deps: ConsumerDeps = { memberships: d1Down, placements: working };
    expect(await handleImportMessage(valid(), deps)).toEqual({ ack: false, note: "database-failed" });
  });

  it("the dead-letter consumer retries when the company lookup fails", async () => {
    expect(await handleDeadLetter(valid(), { placements: broken })).toEqual({ ack: false, note: "database-failed" });
  });

  it("retry delays grow 10, 20, 40 ... and stop at 5 minutes", () => {
    expect([1, 2, 3, 4, 5, 6, 10].map(retryDelaySeconds)).toEqual([10, 20, 40, 80, 160, 300, 300]);
  });
});

/** A batch whose messages record what the consumer asked for, including the retry delay. */
function recordingBatch(bodies: unknown[], attempts: number) {
  const calls: string[] = [];
  const messages = bodies.map((body, i) => ({
    id: `r-${i}`,
    timestamp: new Date(),
    body,
    attempts,
    ack: () => calls.push(`ack r-${i}`),
    retry: (options?: QueueRetryOptions) => calls.push(`retry r-${i} after ${options?.delaySeconds ?? "default"} s`),
  }));
  const batch = { queue: IMPORT_QUEUE, messages, ackAll: () => calls.push("ackAll"), retryAll: () => calls.push("retryAll") };
  return { batch: batch as unknown as MessageBatch<unknown>, calls };
}

describe("each message is acknowledged or retried on its own", () => {
  const outcome = async (body: unknown): Promise<Outcome> => (body === "ok" ? { ack: true, note: "x" } : { ack: false, note: "y" });

  it("one failing message does not make the queue redeliver the messages that succeeded", async () => {
    const batch = batchOf(IMPORT_QUEUE, ["ok", "fail", "ok"]);
    const ctx = createExecutionContext();
    await consumeBatch(batch, outcome);
    const result = await getQueueResult(batch, ctx);
    const [first, second, third] = batch.messages.map((m) => m.id);
    expect(result.explicitAcks.sort()).toEqual([first, third].sort());
    expect(result.retryMessages.map((m) => m.msgId)).toEqual([second]);
    expect(result.retryBatch.retry).toBe(false);
  });

  it("asks for each retry with a delay that grows with the message's attempts, never the whole batch", async () => {
    const first = recordingBatch(["ok", "fail"], 1);
    await consumeBatch(first.batch, outcome);
    expect(first.calls).toEqual(["ack r-0", "retry r-1 after 10 s"]);
    const third = recordingBatch(["fail"], 3);
    await consumeBatch(third.batch, outcome);
    expect(third.calls).toEqual(["retry r-0 after 40 s"]);
  });
});
