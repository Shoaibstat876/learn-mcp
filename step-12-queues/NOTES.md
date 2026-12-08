# Step 12 notes: Background work with Queues

**Live `/mcp` URL:** https://learn-mcp-step-12.shoaibstar876.workers.dev/mcp

**Deployed version:** `8c3e5212-c032-4f49-bdb5-1d602ca1937e` (2026-12-08), compatibility date 2026-12-08, Cloudflare Workers Paid plan.
**Live company:** "AUREX Demo Alpha's company" (shared tier, row-level security), seeded once with the demo sales (73 orders) on Step 12's own Neon branch (`step-12`). Step 12 has its own D1 database, KV namespace, two Hyperdrive configs (caching off), two queues and Neon branches (`step-12`, and `step-12-test` for the tests). It shares none of them with Steps 00–11.

## What this step adds

| Tool | What it does | Annotations |
| --- | --- | --- |
| `bulk_import_orders` | Company admins only. Takes CSV text (header `order_ref,order_date,customer,product,quantity`, at most 1,000 rows and 100,000 characters), checks every row at once, records an import in Neon, splits the checked rows into batches of 50 and puts them on the queue, then answers straight away with an import ID | write, not idempotent (each call starts a new import; rows with their own `order_ref` are still recorded only once) |
| `get_import_status` | The caller's own imports only: rows done, rows failed with the reason for each (the first 10, then a count), rows pending, finished or not, and a `stalled` flag | read-only |

- **Queues:** `learn-mcp-step-12-order-imports` (producer and consumer in this Worker: batch size 2, 5 s batch window, 3 retries, retry delay 10 s, concurrency 2) and its dead-letter queue `learn-mcp-step-12-order-imports-dlq`, which has its own consumer in the same Worker.
- **Tenant envelope:** every message carries `{orgId, userId, requestId}` from the verified request, never from tool input. Log fields start with `org:<orgId>:import:<id>`.
- **The consumer, for each message:** it parses the message (a malformed one is acknowledged and logged, never retried), then opens one transaction in the company's own database under row-level security:
  - It locks the import row and checks that the import belongs to the envelope's company and was started by the envelope's user; otherwise it writes nothing.
  - **After the lock is held**, it reads the user's *current* role in D1. If the user was removed or demoted, the import becomes `refused` with a reason and the remaining rows fail.
  - Otherwise each unsettled row records its order in its own savepoint, settled done or failed with a reason in the same transaction.
  - When every row is settled, the import becomes `done`.
- **Retries:** database or D1 failures retry the message with a growing delay (10 s, 20 s, 40 s … up to 5 min). After 3 retries it goes to the dead-letter queue, whose consumer marks its unsettled rows failed so the import still finishes.
- **Idempotency:** `import_rows` has the key (company, import, row) and orders have a unique `order_ref` (the row's own, or `IMP-<id>-<row>`). A repeated message finds its rows settled and writes nothing.
- **Reconciliation:** the import is registered first with the user's `UserState` Durable Object. Two hours later its alarm closes anything still unfinished (unsettled rows failed, done rows kept) and keeps retrying every 15 minutes while the database is down. Reconciliation never records an order.
- **Migration `0010_imports.sql`:** tables `imports` and `import_rows`, with row-level security forced, the `tenant_isolation` policy, no TRUNCATE, and for the connector role only SELECT and INSERT plus UPDATE of `status`, `reason` and `finished_at` on `imports`. Applied to both tenant databases (`neondb` and `stockroom_enterprise`) on `step-12` and `step-12-test`.
- **CI:** `.github/workflows/step-12-ci.yml` runs the typecheck and the offline suites (`npm run test:ci`) on Node 24.23.0, never the Neon-backed tests.

## How to run it

Run these from `step-12-queues/`. The git-ignored `.dev.vars`, `.env.test` and `.env.live` files must exist; `.dev.vars.example` shows the local values.

| Command | What it does |
| --- | --- |
| `npm install` | Installs the dependencies |
| `npm run dev` | Runs the Worker locally at `http://localhost:8787/mcp` |
| `npm test` | Runs the Neon-backed tests (against `step-12-test`), the offline tests and the Node tests |
| `npm run test:ci` | Runs only what needs no database (what CI runs) |
| `npm run typecheck` | Type-checks the code |
| `npm run deploy` | Deploys `learn-mcp-step-12` |

## Tests (2026-12-08, `step-12-test` Neon branch only)

| Suite | Tests | Result |
| --- | --- | --- |
| Workers runtime, Neon-backed (16 files) | 248 | 248 passed |
| Workers runtime, offline: the database is unreachable on purpose (4 files) | 37 | 37 passed |
| Node (migration runner, dates and identity, search, widgets, CSV import) | 40 | 40 passed |
| **Total runs** (`npm test`) | **325** | **325 passed, 0 skipped** |

- The 325 runs are 305 distinct tests: the 14 `UserState` tests and the 6 tenant-helper tests run in both Workers configurations.
- **New in Step 12: 49 tests.**
  - `test/imports/import-flow.test.ts` (20, on Neon): recording and failed rows, batches of 50 in any order, duplicate delivery, re-importing the same order refs, envelope mismatches, dedicated-database routing, status visibility, removal and demotion mid-import, the dead-letter consumer, partial queue failures and late messages, reconciliation (including through the real `UserState` alarm), D1 failing inside the transaction, and the full flow over `/mcp` with the local queue.
  - `test/offline/queue-consumer.test.ts` (13).
  - `test/state/import-watch.test.ts` (4).
  - `test-node/csv-import.test.ts` (12, including byte limits with multibyte text).
- **Inherited suites updated for the two new tables and tools:** cross-tenant data matrix, connector role, query check and the tool lists (now 23 tools).
- **Typecheck:** passed.
- **First run:** 5 failures, all from the test setup Claude wrote, not the server code.
  - The offline-only tests had also run against the real database; they now run only in the offline configuration.
  - The 120-row test timed out at 180 s, because each round trip from the development machine to Neon took about 266 ms. Its timeout is now 600 s, with the measurement in a comment.

## Live evidence (2026-12-08)

### MCP Inspector 2.18.0 (CLI), signed in as AUREX Demo Alpha (admin)

| Check | Result |
| --- | --- |
| `/mcp` without a token, or with a bad one | 401, with a `WWW-Authenticate` pointer to the protected-resource metadata |
| `tools/list` | 23 tools, including `bulk_import_orders` and `get_import_status` |
| Import `IMP-E1B3047228E9108D` (6 rows) | 1 row failed the checks at once (future date). The queue recorded 4 and failed 1 (unknown product). Finished `done`, every row counted, **8.5 s** from start to finish (server timestamps) |
| Duplicate: the same 3 `order_ref`s again (`IMP-3A3F2E8AF3926EA4`) | 0 done, 3 failed "already exists". Nothing recorded twice |
| Routing | The rows are in the shared database only; the enterprise database has none |
| Controlled retry and dead-letter test (`IMP-95C4FFBC94390D6B`, 2 rows) | See below |

**Retry and dead-letter test:**
1. Claude paused delivery on the main queue, started the import, and held a row lock on **that import only**, as the branch owner.
2. Claude resumed delivery. All 4 attempts timed out on the lock (Postgres code 57014), 16, 26 and 46 s apart.
3. The message moved to the dead-letter queue. Its first attempt there was retried too.
4. After Claude released the lock, the dead-letter consumer marked both rows failed ("still failed after several attempts") and finished the import.

No order was written, and nothing else was locked.

**Speed:** the consumer took about 1 s for a batch of 5 rows; the rest of the 8.5 s was queue delivery and the 5 s batch window. That is one small sample: a full 50-row batch was not measured live.

### Client evidence summary

| Client | Import | Result | Time |
| --- | --- | --- | --- |
| Claude | `IMP-AE859DFD6BB194B2` | `CL12-001` and `CL12-002` recorded; row 3 failed ("No product named INVALID-PRODUCT-12"); finished `done`, 0 pending | 6.5 s |
| ChatGPT (custom MCP server) | `IMP-3435A3BBB40078C8` | `GPT12-001` and `GPT12-002` recorded; row 3 failed (same reason); finished `done`, 0 pending | 7.1 s |

Times are from the server's own timestamps. In both clients the assistant called `bulk_import_orders`, then `get_import_status` until finished.

**About the screenshots:** `claude.png`, `chatgpt.png` and `chatgpt-tools.png` show the assistants' summary tables of the real tool results, not the raw tool-call blocks. The live database check below confirms every figure in them. `claude.png` shows a screen-recorder badge, which is not part of the answer.

### Live database check (read-only transaction on the `step-12` branch)

- Both client imports are `done`, with 2 rows done and 1 failed each.
- The 4 client orders exist: Harbor Mart, Black Tea 1kg × 2 and × 3, for each client.
- The company has **81 orders** (73 seeded + 4 test imports + 4 client imports), all with distinct `order_ref`s.
- All 5 imports are finished, and no `S12V-DLQ-` order exists.

### Original evidence

- Screenshots in this folder: `claude.png`, `chatgpt.png`, `chatgpt-tools.png`.
- Originals and descriptive copies, with SHA-256 hashes, are kept outside the repo (`04-Verification\step-12\`), together with the Inspector outputs and a summary of the queue logs.

## Looking ahead: file uploads

Today the CSV travels as text inside the tool call, so it passes through the model's context. That is why `bulk_import_orders` keeps a 100,000-character, 1,000-row limit.

Once clients support MCP's File Uploads extension (an experimental draft), the import would split in two:
1. A call asks for an upload target. The server records the import and returns a short-lived pre-signed URL for a Cloudflare R2 object under `org:<orgId>:imports:<importId>.csv`. The URL is bound to the company, the user, a size limit and an expiry.
2. The client sends the file there directly over HTTPS, so the bytes never pass through the model.

`bulk_import_orders` would then take the upload's ID instead of CSV text, check that the object belongs to the caller's company, and stream it from R2. It would parse and check it in chunks and put the same batches of 50 on the same queue. The consumer, the tenant envelope, the role check after the lock, idempotency and the dead-letter queue would not change.

Larger limits become possible, and the object would be deleted when the import finishes. The model would only ever see the import ID and the status. The text path would stay as a fallback for clients without uploads.

## Known limitations

- **The role and the orders live in different databases** (D1 and Neon), with no shared transaction. A removal or demotion that lands while one batch is being written does not stop that batch, only the ones after it. The check runs as late as possible: after the import's lock, right before the writes.
- **Reconciliation is not proven live.** The alarm was proven by the automated tests, not seen on the live server. All 5 live imports finished long before their two-hour watches fell due, so the alarm could only find them already finished. Its log lines are in Workers Logs, but they were not checked for this submission.
- **Dead-letter coverage:** the queue was tested with a controlled lock on one import, not a real database outage.
- **The dedicated tier was not exercised live.** Routing to the dedicated database is proven by the tests; the live company is on the shared tier.
- **Log noise:** every request logs `postgres connection error { code: 'TypeError' }` when the connection closes after commit. This comes from code inherited since Step 06; every operation succeeded.
- **Live speed:** the time for a full 50-row batch on the live server is not measured yet. Each row costs about 7 database round trips.
- **Token handling:** the MCP Inspector's token was kept in an encrypted file store and deleted after the run.

## Reflection

- **What I learned:** I learned how queues process orders in the background and how to check which orders are successful or failed.
- **What was hard and how I got past it:** I found it difficult to verify imports in both Claude and ChatGPT, but I followed the steps carefully and checked the successful and failed orders in both clients.
- **What I will learn next on my own:** I want to learn how Cloudflare Workflows manage long-running tasks and understand when to use workflows instead of queues.
