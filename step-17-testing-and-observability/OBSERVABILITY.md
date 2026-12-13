# Observability: what this server records, and what it never records

Step 17 adds structured logs and trace spans to every MCP tool call, every refused request, both queue paths and the report Workflow. This file says what each record holds, how one request is followed into its background work, what logging and tracing cost, and what is still only verified offline.

**Status.** Implemented and verified offline: `test/offline/observability.test.ts` (18 tests) runs the real server in the Workers runtime and checks every record shape below. **Not yet verified live:** no deploy has been made, so no log or trace has been seen in Workers Logs or the trace view. The live check is in `DEPLOY-CHECKLIST.md`.

## Where the code is

| File | What it does |
| --- | --- |
| `src/observability/log.ts` | Builds every record. Pure: fixed fields, each value checked (ids, codes, a closed list of error types), anything that fails a check becomes `"invalid"`. `emit` never throws. |
| `src/observability/trace.ts` | `withSpan` and `activeSpanIds` over Cloudflare's tracing API (`cloudflare:workers`). If tracing is missing or throws, the work runs exactly as before. |
| `src/observability/tool-calls.ts` | Wraps `server.registerTool` once, so every tool call gets a span and one `tool_call` record, and also logs input-validation errors, which the MCP SDK rejects before any tool callback runs. |
| `src/observability/queue.ts` | Wraps each queue consumer: one span and one `queue_message` record per message. |
| `src/server.ts`, `src/index.ts` | Install the wrappers; log refused requests (`request_refused`). |
| `src/db/tenant-db.ts` | One `db.transaction` span per tenant transaction. |
| `src/reports/start.ts`, `src/reports/workflow.ts` | A span around `workflow.create`; one `workflow_run` record when a run starts. |

The audit log (step 16, Neon `audit_log`) is unchanged. It is the record of who did what. These logs are for operating the server, and a tool call writes exactly one audit entry as before. Tests check that the audit entries are identical with and without logging, including when the log sink throws.

## The records

Every record is one JSON line written with `console.log`, so Workers Logs indexes each field.

**`tool_call`**, one per tool call that reached a tool callback or failed input validation:

| Field | Value |
| --- | --- |
| `tool` | The tool's name. |
| `orgId`, `userId`, `requestId` | From the verified tenant (step 7), never from tool input. |
| `traceId` | The Workers trace id, when the request is traced. |
| `durationMs` | Wall time of the call. Can read 0 for work without I/O (see Limits). |
| `outcome` | `ok`, `pending` (waiting for a confirmation), `refused` or `error`. |
| `errorType` | One of `validation`, `scope`, `role`, `rate_limit`, `confirmation`, `database`, `tool_error`, `exception`; absent on success. |
| `code` | A short error code (for example `ECONNRESET`) for an exception; never its message. |

**`request_refused`**, when a request is stopped before any tool runs: `reason` is `scope` (the token lacks the scope, answered with a 403 challenge), `membership_gone` (removed from the company) or `tenant_unavailable` (the tenant could not be resolved), plus the operation and ids.

**`queue_message`**, one per consumed message: `queue`, `orgId`, `requestId`, `producerTraceId`, `traceId`, `attempts`, `durationMs`, `outcome` (`ack` or `retry`) and a short `note`.

**`workflow_run`**, once when a report run starts: `workflow`, `runId`, `orgId`, `requestId`, `producerTraceId`, `traceId`.

## What is never logged

Records are built field by field from fixed names; nothing is copied in whole. So these never appear, and tests check the dangerous ones by searching the log lines:

- tool arguments (a test sends a secret-looking note and checks it is absent), tool results and model text;
- tokens, `Authorization` headers, API keys, `BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_KEY`, connection strings;
- email addresses (a role-refusal test checks the address and the token are absent), names, customer records;
- approval URLs and confirmation tokens;
- error messages, which can quote data; only the error type and a short code are kept.

Query strings in request URLs are redacted by Workers itself (`redactQueryString: true` in `cloudflare.config.ts`), because OAuth redirects carry codes in them.

## Spans

| Span | Where | Attributes |
| --- | --- | --- |
| `tools/call <tool>` | every tool call | `mcp.tool.name`, `tenant.org_id`, `request.id`; status `error` when the tool returns an error |
| `db.transaction` | every tenant transaction | `db.system`, `db.binding`, `db.access` (read or write), `tenant.org_id` |
| `queue.send order-imports`, `queue.send events` | producers | `messaging.system`, `messaging.destination.name`, batch size |
| `queue.consume <queue>` | consumers | messaging attributes, delivery attempts, `tenant.org_id`, `request.id`, the producer's trace id |
| `workflow.create sales-report` | starting a report | `workflow.name`, `tenant.org_id`, `request.id` |

A failed span records only the error's class name, never its message.

## Following one request into its background work

Trace context does not cross a queue or a Workflow, so a request and the work it starts are **separate traces**. They are joined in two ways:

1. **By id, always.** The tenant envelope that every queue message and Workflow run already carries (`orgId`, `userId`, `requestId`) now also carries the producer's `traceId` and `spanId`. The consumer logs them as `producerTraceId` and the same `requestId`, so a search for one `requestId` finds the tool call, the queue message and the run.
2. **By span link, where supported.** The consumer span adds a link to the producer's span (`link.kind: producer`). Linking depends on Cloudflare's tracing API, which is in open beta; if it is missing, the ids in (1) still join the traces.

Malformed trace ids in an envelope are dropped, never trusted, and do not reject the message. Envelopes from before step 17 still parse.

The report Workflow logs a record instead of opening a span, because a Workflow invocation can be replayed and may never settle, which would leave a span open.

## Sampling and cost

`cloudflare.config.ts` samples every request (`headSamplingRate: 1`) for both logs and traces. At one learner's traffic this stays inside the included allowance, and a sampled-out request would have no trace to show during grading. The figures read from Cloudflare's observability pricing during this phase: 50 GB of logs and traces a month included, then USD 0.25 per GB; 10 GB-month of storage included, then USD 0.10; 7 days of retention. Before real traffic, recheck the pricing page and lower `headSamplingRate` (for example to 0.1), because traces are in open beta and their pricing may change.

## Limits (honest)

- Tracing is in **open beta**: span and attribute names may change, and the API is used defensively.
- Workers reports time spent without I/O as 0 ms (a Spectre mitigation), so `durationMs` and span lengths measure I/O-bound time.
- Traces are not propagated to outside services (Neon, the Claude API).
- A validation error is logged but **not audited**: the MCP SDK rejects invalid input before any tool callback runs, so the step 16 audit wrapper never sees it. That is unchanged step 16 behaviour, recorded here rather than changed.

## Looking at it once deployed

The step README uses `npx cf o11y telemetry query` for logs, traces and metrics and `npx cf observability tail` for live logs. Check their options with `npx cf --help` at deploy time. Useful queries: all records for one `requestId`; `event = "tool_call" AND outcome = "error"` grouped by `errorType`; `event = "queue_message" AND outcome = "retry"`.

**How it was read here:** both commands returned 403 (`cf observability tail`: error 10104, no access to Workers Observability), because the CLI's OAuth sign-in has no observability scope. The records below were read instead in the Cloudflare dashboard (Workers, `learn-mcp-step-17`, Observability), read-only.

## Verified live (Phase E3, 2026-12-13 20:32 to 20:42 UTC)

Deployed version `c3e48040-65c4-4f8e-b467-450a18857ad3`, called from claude.ai through the "AUREX MCP - Step 17" connector (OAuth with PKCE S256 and Claude's client metadata document), with only that connector switched on.

**`tool_call` records.** Ten calls, ten records, each with `event`, `tool`, `orgId`, `userId`, `requestId`, `traceId`, `durationMs` and `outcome`:

| Tool | Outcome | `errorType` | `durationMs` |
| --- | --- | --- | --- |
| `list_my_companies` | ok | none | 377 |
| `get_sales_summary` (twice) | ok | none | 255, 262 |
| `list_orders` | ok | none | 267 |
| `search_sales_policy` | ok | none | 570 |
| `find_products` | ok | none | 609 |
| `start_sales_report` | ok | none | 1239 |
| `get_report_status` | ok | none | 315 |
| `bulk_import_orders` (form confirmation shown) | pending | `confirmation` | 34 |
| `bulk_import_orders` (confirmation declined) | refused | `confirmation` | 269 |

Every record's `traceId` equals the `$metadata.traceId` Cloudflare gives the same invocation. No record carried tool arguments or results.

**Spans in one trace (native propagation).** Trace `ab4a54bd…` (`list_orders`): the `tools/call list_orders` span (`mcp.tool.name`, `tenant.org_id`, `request.id`) is the parent of a `db.transaction` span (`db.system` postgresql, `db.binding` HYPERDRIVE, `db.access` read, `tenant.org_id`). Two more `db.transaction` spans (one read, one write) sit directly under the request's root span, outside the tool span. Cloudflare's automatic spans (Hyperdrive `connect`, D1 queries, Durable Object storage and RPC) are in the same trace. Trace `9c097f02…` (`start_sales_report`): `workflow.create sales-report` is a child of `tools/call start_sales_report`.

**Request to Workflow (correlation by shared ids, not one trace).** Instance `RPT-4F6F08C0922A1CAC2746DEEEC123C11F` received the envelope `requestId` `5584c0c9-…` and `traceId` `9c097f02…`, the same ids as the `start_sales_report` call. In the dashboard it ran four steps and is waiting at "wait for approval". Nothing was published.

**`workflow_run`: observed later (correction).** In Phase E3 the record did not show in searches made about two to four minutes after the run started over a one-hour window, and this file called it an open finding. In Phase E3B (about 20:59 UTC) a search for `workflow_run` over six hours found it: one event at 20:36:33 UTC, `$workers.eventType` "workflow", entrypoint `SalesReportWorkflow`, `instanceId` and `runId` `RPT-4F6F08C0922A1CAC2746DEEEC123C11F`, `requestId` `5584c0c9-…` and `producerTraceId` `9c097f02…` (both matching the `start_sales_report` call), and its own `traceId` `d6206a80…`. The code was right and nothing was changed. The most likely reason it was missed is ingestion delay (the dashboard warns events can take minutes to appear); that is an inference, not proven.

**Not exercised.** Queue correlation (`queue_message` with `producerTraceId`): the only queue producer called, `bulk_import_orders`, was declined at its confirmation, so no message was sent.

**Sensitive data (dashboard search over the past hour).** `eyJ` (JWT prefix) 0 events; `Bearer` 0; the account's email domain 0; `refunds` (a tool argument) 0; `Harbor Mart` (a value in a tool result) 0. `password` matched 1 event: the column name in the parameterized SQL text (`?` placeholders, no values) that Cloudflare's automatic D1 span recorded for the sign-up insert. The ten OAuth endpoint events (`/api/auth/oauth2/authorize`, `continue`, `consent`, `token`) showed URLs without query strings (`redactQueryString: true`), and no `code`, `state` or verifier. Two searches (`postgres://`, `code=`) were parsed as filters by the dashboard and are inconclusive; they were redone in Phase E3B (below).

## Phase E3B checks (2026-12-13, 20:59 to 21:15 UTC, read-only)

**One more Claude run, read-only by design.** The prompt named its tools ("Call only these AUREX MCP - Step 17 tools: list_my_companies, get_sales_summary, list_orders (limit 3). Call no other tool and change nothing.") with only the Step 17 connector switched on. Claude called exactly those three; three more `tool_call` records appeared (20:59:38 UTC, all `ok`, 432, 446 and 409 ms), making 13 in the window. Results were unchanged: 73 orders, 2,388 units, 11,059.40 revenue.

**A second trace of a tool call.** Trace `f9f50352…` (`list_orders`): the `tools/call list_orders` span holds the rate-limit Durable Object call (`takeReadSlot`) and a `postgresql db.transaction` span (338 ms) with its `connect`; the request's D1 membership query and two more `db.transaction` spans sit under the root. The dashboard's trace view shows the tree.

**Metrics (dashboard, Metrics tab, last 24 hours, read at about 21:03 UTC).** 82 invocations, 85 subrequests, 0 errors (no exceeded memory or CPU, internal, load-shed or uncaught-exception errors), 1 client disconnect (cancelled). CPU time P50 25 ms, P99 65 ms; request duration P50 361 ms, P90 914 ms, P99 about 1 s; memory P99 21.8 MB. Version `c3e48040` takes 100% of traffic. The wall-time P99 of 61 s is most likely the Workflow invocation that waits for approval, not a request (not proven).

**Sensitive-data searches, redone.** Each term was given to the dashboard as free text through its URL (`needle`), over the last 24 hours (everything since this Worker was first deployed). Controls matched: `tool_call` 13, `https://` 181, `SELECT` 175, `Authorization` 53. Zero events for: `postgres://`, `postgresql://`, `neon.tech`, `sslmode`, `code=`, `state=`, `client_secret`, `BETTER_AUTH_SECRET`, `eyJ`, `Bearer`, `gmail`, `Harbor Mart`, `Peshawar Traders` and `SO-1072` (both in the E3B `list_orders` result), and `arguments`. `password` matched the same single D1 column name as before. The `Authorization` matches are Cloudflare's own record of each request's headers: the header's value is stored as asterisks only (checked by script without displaying it), and the other match is the header's name in a list. This covers these terms in this window only; it is not proof that nothing else sensitive exists.

**Personal data in Cloudflare's request records (finding).** Cloudflare's automatic invocation records (not this server's `tool_call` records) keep each request's headers, including the client IP (`cf-connecting-ip`, `x-real-ip`), country and user agent, for the Workers Logs retention period. This is personal data about the caller. It is recorded here as an optional improvement (for example, filtering request headers out of invocation logs if Cloudflare allows it); nothing was changed.

**CORS and response headers, assessed (no change made).**

| Observation | Assessment | Class |
| --- | --- | --- |
| `OPTIONS /mcp` (a browser's CORS preflight) gets 401 | `requireMcpAuth` runs before the MCP handler and a preflight carries no token. Claude and ChatGPT call `/mcp` from their servers, not from a browser page, so they never send a preflight (the Claude connector works). Only a browser-based client on another page would be blocked, and the handler would refuse a foreign `Origin` anyway (below). | Compatibility concern, browser clients only |
| `Origin` checking | The `agents` handler checks the `Host` header and allows only `localhost` and this Worker's own host as `Origin`, answering 403 to any other, as the 2026-07-28 transport spec requires. It runs after the token check, so a request with a foreign `Origin` and no valid token gets 401, not 403. It is refused either way and nothing runs. | Compatibility concern (strict spec ordering); not a security gap |
| No `nosniff`, frame or CSP headers on `/mcp` | `/mcp` answers JSON or an event stream, never a page a browser renders, so these headers protect little there. `X-Content-Type-Options: nosniff` would be a cheap addition. | Optional improvement |
| The sign-in, consent and approval pages | Checked live: `Content-Security-Policy` with `frame-ancestors 'none'` (no framing), `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` are sent (`src/auth/pages.ts`). The Phase E3 note "no security headers" applies only to `/mcp` and its 401 answers. | Expected behaviour |
| No HSTS header | The Worker is served on `workers.dev`, and the whole `.dev` top-level domain is on browsers' HSTS preload list, so browsers use HTTPS only. | Expected behaviour |

**The waiting report run.** Read-only database check: `RPT-4F6F…` has status `awaiting_approval`, stage "waiting for approval", a saved summary, no approver and no finish time; it is the company's only report row, and the company still has 73 orders. The dashboard shows the instance "Waiting" with four steps done. If nobody approves it, `step.waitForEvent` times out after 7 days (about 2026-12-20 20:36 UTC) and the Workflow's `expire` step marks the report `expired`; nothing is published. Until then it takes one of the user's five open-report places (`MAX_OPEN_REPORTS`). No effect on orders or imports was found.

**Queue correlation.** Exercised later the same night in an owner-approved one-row check (see the next section).

## Queue live check (2026-12-13, 21:17 to 21:24 UTC, owner-approved)

One order row (`E3B-Q-0001`, Harbor Mart, Toothpaste 150g, quantity 1) imported through claude.ai with only the AUREX MCP - Step 17 connector on. The owner typed IMPORT in the confirmation form; Claude did not confirm.

- **First attempt timed out.** Nobody answered the form within its 121-second limit, so the call failed and returned no import ID. No message was sent and nothing was written. The owner then asked Claude to retry once and confirmed.
- **Producer.** `tool_call` for `bulk_import_orders` (outcome ok, 886 ms) and the log line `import queued` (1 batch, 1 row), both with requestId `05612d57…` and trace `fd06c257…`.
- **Consumer.** One `queue_message` record at 21:23:26 UTC: queue `learn-mcp-step-17-order-imports`, same requestId, `producerTraceId` `fd06c257…` (the tool call's trace), own trace `501e7298…`, attempts 1, outcome `ack`, note `recorded`, 1,890 ms. A search for the one requestId returns the tool call, the producer log and the consumer record.
- **Consumer trace.** `queue` → `queue.consume learn-mcp-step-17-order-imports` (1.89 s) with two `postgresql db.transaction` spans (282 ms, 1.28 s) and a Durable Object call (`watchEvents`) for the import event.
- **Database (read-only check after).** Import `IMP-6BE43CD31F3999B7`: one `import_rows` row, status `done`. One order `E3B-Q-0001` (2026-12-13, Harbor Mart, 1 × 1.60). Totals 74 orders, 2,389 units, 11,061.00 (were 73, 2,388, 11,059.40), as predicted. No duplicate.
- **Not tested here.** Redelivery and the dead-letter queue (offline tests only); a second identical import was not attempted.

Evidence for this section (screenshots, metrics and search records, with checksums) is kept outside the repository, in the AUREX workspace (`04-Verification/step-17/evidence/`).
