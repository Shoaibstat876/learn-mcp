// Step 17 (decision D5): the tenant database's connect timeout, tested in Node with no database.
//
// A local TCP server accepts the connection and then never answers, the case the timeout exists
// for. pg (the same version the Worker bundles) must give up with an error instead of waiting for
// ever. The mechanism is shown with a short timeout so the test stays fast; the real value is
// asserted separately. Statement limits are not set by the code: they live on the connector role
// (migration 0005, statement_timeout 5s) and are checked on real Postgres by test/sales-tools.test.ts.

import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { test } from "node:test";
import pg from "pg";
import { CONNECT_TIMEOUT_MS, clientOptions } from "../src/db/timeouts.ts";

test("the tenant client waits at most 10 seconds for a connection", () => {
  assert.equal(CONNECT_TIMEOUT_MS, 10_000);
  assert.deepEqual(clientOptions("postgresql://placeholder@127.0.0.1:1/none"), { connectionString: "postgresql://placeholder@127.0.0.1:1/none", connectionTimeoutMillis: 10_000 });
});

test("with a connect timeout, pg gives up on a server that accepts the connection and never answers", async () => {
  const sockets: Socket[] = [];
  const silent = createServer((socket) => void sockets.push(socket)); // accepts, never replies
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const port = (silent.address() as { port: number }).port;
  try {
    const options = { ...clientOptions(`postgresql://placeholder:placeholder@127.0.0.1:${port}/none?sslmode=disable`), connectionTimeoutMillis: 300 };
    const client = new pg.Client(options);
    client.on("error", () => {});
    const started = Date.now();
    await assert.rejects(client.connect(), /timeout/i);
    const waited = Date.now() - started;
    assert.ok(waited >= 250 && waited < 5_000, `gave up after ${waited} ms`);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  }
});
