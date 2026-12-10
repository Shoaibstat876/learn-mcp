**Live `/mcp` URL:** https://learn-mcp-step-15.shoaibstar876.workers.dev/mcp

# Step 15 notes: Events

**Deployed version:** `84c42770-b00d-4e2a-9090-5bff51ab05ab` (2026-12-10), compatibility date 2026-12-09, Cloudflare Workers Paid plan. Workflow `learn-mcp-step-15-sales-report`; queues `learn-mcp-step-15-order-imports`, `learn-mcp-step-15-events` and their dead-letter queues.
**Live company:** "Shoaib's company" (shared tier, row-level security), seeded once with the demo sales (11 products, 12 customers, 73 orders) on Step 15's own Neon branch (`step-15`). Step 15 has its own D1 database, KV namespace, two Hyperdrive configs (caching off), four queues, Workflow and Neon branches (`step-15`, and `step-15-test` for the tests). It shares none of them with Steps 00–14.

**Who did what:** Claude (Claude Code) planned and wrote the code, the migration and the tests, ran the tests, provisioned the Step 15 resources, applied the migration, set the secret, deployed, seeded the company, set its sales threshold, recorded the demo order through the Step 15 connector, and ran the read-only server checks. I approved each phase, did every sign-in, ran the Claude and ChatGPT checks, took the screenshots, and do all the Git work and the submission myself. The Reflection is in my own words.

## What this step adds

Two business events, recorded with the change that causes them and delivered through a queue:

| Event | When | Payload (no personal data beyond the customer's business name) |
| --- | --- | --- |
| `order.created` | `create_order` or `submit_draft` records an order | `order_ref`, `order_date`, `customer`, `total`, `currency` |
| `sales.threshold_reached` | an order (or a bulk-import batch) takes a calendar month's sales to the company's `sales_threshold` or above; once per company per month | `month`, `total`, `threshold`, `currency` |

| Tool or method | What it does | Annotations |
| --- | --- | --- |
| `list_recent_events` | The fallback for clients without the Events extension: the company's events, newest first, with `delivered` and paging (`before`, `limit` 1–20) | read-only, idempotent |
| `events/list` | The MCP Events extension (`io.modelcontextprotocol/events`): both event types, `delivery: ["poll"]`, no arguments, payload schemas | read |
| `events/poll` | Creates or refreshes the caller's subscription and returns what arrived after the cursor (`null` = from now); `truncated`, `hasMore`, `nextPollMs` | read |

- **Transactional outbox (`0013_events.sql`).** Each event is a row in `public.event_outbox`, inserted in the same transaction as the order. A rolled-back order records no event; a committed one always has its event. Row-level security is forced; the connector role may insert and read events and update only `published_at` and `dead_lettered_at`.
- **Queue delivery.** After the commit, the event IDs go on `learn-mcp-step-15-events`. The consumer re-reads them under the message's company, looks up the company's **current** members in D1, hands each event to each member's `UserState` Durable Object, then marks the events published. After 3 retries a message goes to `learn-mcp-step-15-events-dlq`, whose consumer marks its events dead-lettered.
- **Nothing lost if the Worker stops after the commit.** Before the transaction starts, the write registers its candidate event IDs with the acting user's `UserState` and arms an alarm. The alarm re-sends any committed event that is still unpublished, with nobody present.
- **Event ID and deduplication.** Every event has an `EVT-` + 32 hex ID. A user's `UserState` ignores an ID it already has, so a repeated queue delivery or a re-send stores nothing twice. In the database, `UNIQUE (org_id, dedupe_key)` allows one `order.created` per order and one `sales.threshold_reached` per company per month.
- **Concurrent orders.** The threshold check takes a per-company, per-month advisory lock after the order is inserted and before the month's total is read, so two orders that cross the threshold only together still record exactly one event.
- **Bulk imports count.** Imported orders add to the month's total and can record `sales.threshold_reached`; they record no `order.created` (up to 100 per batch would flood a client).
- **28 tools** in all (Step 14's 27 plus `list_recent_events`).

## Where subscriptions live: the trade-off

I keep subscriptions, the inbox and the last threshold sent **per user**, in each user's `UserState` Durable Object (`org:<orgId>:user:<userId>`, from Step 11).

- **Why per user:** a subscription is a user's own choice, the object already exists and is named from the verified company and user, so it can only ever hear its own company's events, and one user's polling never contends with another's. Removing a member needs nothing extra: the consumer reads the current members at delivery time, so a removed member's object is simply no longer delivered to.
- **The cost:** a company-wide event such as `sales.threshold_reached` must be fanned out to every member's object (one call per member per event). For Stockroom's companies (a handful of members) that is cheap; the consumer caps it at 500 recipients.
- **The alternative:** one Durable Object per company (`org:<orgId>`) would make fan-out one call, but it would hold every member's subscriptions and inbox in one place, become a hot spot for busy companies, and need its own check that a poll only reads the caller's own entries. I would switch to it for companies with hundreds of members.

## From an event to a report: example flow

1. A manager's order takes December's sales past the company threshold (USD 500.00): the server records `sales.threshold_reached` (`month: 2026-12`, `total: 546.00`).
2. The client sees it, through `events/poll` where Events is supported or through `list_recent_events` where it isn't.
3. The event's description tells the model it is a good moment to offer a sales report, so the assistant asks: "December reached its target. Shall I prepare a sales report?"
4. On yes, it calls `generate_sales_report` (Step 14) for the period: a client with MCP Tasks gets a task handle and the `task-status` widget; any other client gets a run ID to follow with `get_report_status`.
5. An `order.created` event can likewise lead to `list_orders` for the order's lines, shown in the orders table widget.

## Tests

| Run | Where | Result |
| --- | --- | --- |
| Full Neon-backed suite, 19 files, `--maxWorkers=2` | `step-15-test` (endpoint `…mgku78`, timeline `…c72344`) | 290 / 292 passed (two failures, below) |
| Targeted rerun of the two failing files, after the query-check fix | `step-15-test` | 20 / 20 passed |
| Report-tasks cancellation test alone, 5 runs | `step-15-test` | 2 passed, 3 failed |
| Same test, 5 runs, on the frozen `step-14-done` code (baseline, scratch copy) | `step-15-test` | 2 passed, 3 failed: the same failure |
| After the Events spec fixes: typecheck | local | exit 0 |
| After the Events spec fixes: offline suites (`npm run test:ci`) | local, no database | Workers 80 / 80, Node 47 / 47 |
| After the Events spec fixes: events and cross-tenant files | `step-15-test` | 41 / 41 passed |

- **The two failures in the full run:**
  - `test/query-check.test.ts`: my new test-only parameter rule matched an older query too. Fixed; the file passes.
  - `test/reports/report-tasks.test.ts`, "a termination that fails after the row is cancelled": an inherited Step 14 test, unchanged. It fails intermittently on Step 14's own code too (the baseline above), always with the same assertion and with dropped test-database connections in the failing runs. Not a Step 15 regression; I kept the test as it is.
- **New in Step 15:**
  - `test/events/events-flow.test.ts` (17, on Neon): both event types; a dedicated company's events in its own database; rollback (a refused order, and a failure after the event insert); duplicate delivery; two concurrent orders crossing the threshold together record one event; a bulk import crossing it; the alarm before and after the commit, and in a real `UserState` with nobody present; the dead-letter queue; a removed member losing access and receiving nothing; a message naming another company's events delivers nothing; `list_recent_events` paging and isolation; `create_order` through `/mcp` delivered by the real local queue.
  - `test/state/events-state.test.ts` and `test/offline/events-protocol.test.ts` (offline): the inbox, cursors, deduplication, the owner check, watches and the alarm with the database down, `events/list` and `events/poll`.
  - Inherited suites updated for the new table and tool (connector role, data matrix, query check, tool lists, cross-tenant calls).
- **Not run again after the spec fixes:** the full Neon-backed suite. The fixes touch only `events/list` and `events/poll`, whose tests all passed.

## Live evidence (2026-12-10)

### Deployment checks

| Check | Result |
| --- | --- |
| Migration `0013_events.sql` on `step-15` (endpoint `…ccgz5m`, timeline `…256108`, checked first) | applied to both tenant databases; nothing pending |
| `event_outbox` on `step-15` (both databases) | row-level security on and forced; policy `tenant_isolation`; connector: SELECT, INSERT, UPDATE of `published_at` and `dead_lettered_at` only; no BYPASSRLS |
| `POST /mcp` without a token, or with a fake one (`tools/list`, `events/list`) | 401, `WWW-Authenticate` points to `…step-15…/.well-known/oauth-protected-resource/mcp` |
| Authorization-server metadata | 200; issuer on the Step 15 Worker; PKCE S256; client ID metadata documents supported |
| Worker | one version, `84c42770…`; producers for both queues; consumers for all four; secret `BETTER_AUTH_SECRET` |

### Demo setup and event check (through the Step 15 connector, signed in as this company's admin)

- **Company check:** the Step 15 sign-in database holds exactly one company, "Shoaib's company", with one member (admin). `list_my_companies`: current, admin, shared tier.
- **Seed:** the company had no data; the seed copied 142 flat rows, 4 categories, 12 customers, 11 products, 73 orders and 147 lines.
- **Threshold:** `update_company_settings` set `sales_threshold` to USD 500.00; `get_company_settings` read it back. December 2026 had no orders and no events before the demo.
- **Demo order:** `EV15-DEMO-1`, 2026-12-10, Harbor Mart, 70 × Black Tea 1kg at USD 7.80 = **USD 546.00**.
- **Events (`list_recent_events`):**

| Event ID | Event | Data | Delivered |
| --- | --- | --- | --- |
| `EVT-BC384DEA887644DCA1588376E34DD91A` | `order.created` | `EV15-DEMO-1`, Harbor Mart, USD 546.00, 2026-12-10 | yes |
| `EVT-F28191E0F5E14C87A3B4803475FA0D2F` | `sales.threshold_reached` | month 2026-12, total 546.00, threshold 500.00, USD | yes |

Both were recorded at 2026-12-10 01:49:13 UTC in the order's transaction; the first read showed `delivered: false`, the next `delivered: true`, after the live events queue consumer had run.

### Client runs

Both clients were signed in as the admin of "Shoaib's company" and only read; neither created or changed anything.

| Client | Path | Result |
| --- | --- | --- |
| Claude | `list_recent_events` (fallback), limit 10 | 2 events, both 2026-12-10T01:49:13Z: `EVT-F28191E0F5E14C87A3B4803475FA0D2F` `sales.threshold_reached` (2026-12, 546.00 against 500.00, USD) and `EVT-BC384DEA887644DCA1588376E34DD91A` `order.created` (EV15-DEMO-1, Harbor Mart, USD 546.00, 2026-12-10). The `delivered` field was not in the tool output Claude displayed |
| ChatGPT (custom MCP server) | `list_recent_events` (fallback), limit 10 | the same 2 events and data, each with `delivered` = true |

- **Why Claude showed no `delivered` field:** `list_recent_events` returns `delivered` in its structured result, but its text summary (one line per event: time, name, ID, data) leaves it out, and Claude displayed the text. The server's own read before the client checks showed both events `delivered: true`.
- **Screenshots:** `claude.png` (sha256 `d550f0cebca0e647…`) and `chatgpt.png` (`eca92a27cc05819a…`) in this folder show the assistants' tables of the real tool results; every event ID and figure matches the server.

### Native Events support

- **Client support matrix** (https://modelcontextprotocol.io/extensions/client-matrix, read 2026-12-10): the Events column is blank for Claude (web), Claude Desktop and Claude Code; ChatGPT lists **Webhook** only. This server offers **poll** (`events/list`, `events/poll`), which the spec allows: an event type lists "any non-empty subset" of poll, push and webhook, and "No mode is mandatory".
- **So both live checks use the fallback tool**, `list_recent_events`, which returns the same events from the same outbox. Native polling is verified in the automated tests only (subscription, delivery, cursors, duplicates, removed member, cross-company).
- **Checked against the spec:** an unknown event name gets `-32023` (`NotFound`); a client need not declare the extension (the spec says it MAY); a cursor the server can't serve answers `truncated: true`, never an error; a 2025-era request gets `-32601`.

## Known limitations

- **Native Events is unproven live:** no Claude client supports Events yet, and ChatGPT supports only webhooks, which this server does not offer (optional in this step). Push (`events/stream`) is not offered either.
- **The threshold reuses the existing setting.** `sales_threshold` was Step 7's "large-order threshold"; Step 15 uses it as the monthly sales target (0 turns the event off). The settings tools' descriptions still call it the large-order value.
- **`delivered` is not in the tool's text.** Clients that show only the text summary of `list_recent_events` (Claude did) don't see it; adding it to the text needs a redeploy.
- **`delivered` means published.** It shows the queue consumer handed the event to every current member's `UserState`; a member only keeps it if their client has subscribed with `events/poll`.
- **Inherited intermittent test:** the Step 14 cancellation test above, which also fails on Step 14's own code.
- **No search embeddings for this company:** `find_products` matches by words only until `npm run embed` is run.

## Project defence

**Defence video (3 min 48 s):** https://www.youtube.com/watch?v=wTaISZOSS14

## Reflection

- **Learned:** I learned why saving an order and its events in the same database transaction matters. If the order fails, its events roll back too.
- **Hard:** Claude showed both events but left out the delivery status. Comparing the text summary with ChatGPT’s structured result helped me confirm that both events had been delivered.
- **Next on my own:** I’ll read the Cloudflare Queues documentation on retries and dead-letter queues, then test what happens when a queue consumer fails.
