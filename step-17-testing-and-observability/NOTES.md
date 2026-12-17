**Live `/mcp` URL:** https://learn-mcp-step-17.shoaibstar876.workers.dev/mcp

# Step 17 notes: Testing, evals and observability

Status on 17 December 2026: **implemented, and verified locally and in GitHub Actions (run [49127043201](https://github.com/Shoaibstat876/learn-mcp/actions/runs/49127043201)) on disposable Postgres; deployed (version `c3e48040`) and checked live in claude.ai (see Live verification below); not verified on Neon by the test suites, not checked in ChatGPT; both automated evals run on 17 December (see Evals below), manual eval pass not done.** The plan, the new tests and the requirement matrix are in `TEST-PLAN.md`; logging and tracing are in `OBSERVABILITY.md`; the rules are in `ARCHITECTURE.md`.

## Tests (2026-12-13, local)

| Suite | Command | Result |
| --- | --- | --- |
| Typecheck (Worker, tests, widgets, scripts, evals) | `npm run typecheck` | exit 0 |
| Architecture check | `npm run check:architecture` | exit 0, rules A1 to A5 pass |
| Offline Workers runtime | `vitest run --config vitest.offline.config.ts` | 22 files, 228/228 passed, exit 0 (209 in Phase C1, +19 new) |
| Node, no database | the `node --test` part of `npm run test:ci` | 12 files, 104/104 passed, exit 0 (51 in Phase C1, 95 in C2, +9 in D1) |
| Database integration | `npm run test:db:local` (disposable Postgres, pgvector 0.8.2 on PostgreSQL 17.10, the image CI pins) | 24 files, 324/324 passed, none skipped, exit 0. Tenant isolation, from the JSON report: `test/tenancy/cross-tenant.test.ts` 26/26, `test/tenant-isolation.test.ts` 16/16, `test/data-matrix.test.ts` 7/7 and `test/connector-role.test.ts` 13/13 (62 tests in the four files CI requires; separate files, all inside the 324) |
| 10 database Node tests (`migrate`, `dates-and-identity`) | the same command | 10/10 passed, exit 0 |
| GitHub Actions, run [49127043201](https://github.com/Shoaibstat876/learn-mcp/actions/runs/49127043201) (commit cb4a1ed) | push to `step-17-testing-and-observability` | both jobs passed: typecheck, architecture check, offline 228/228, Node 104/104, database 324/324 (24 files, none skipped) and 10/10, from the job logs and the uploaded report |
| On Neon (`step-17-test`) | `npm test` | **not run**: no Neon branch yet (a spending decision). Disposable Postgres is not Neon: see TEST-PLAN.md section 2 |

Totals: 666 test executions, 634 unique tests (32 run in both the offline and the database suites).

## The deliberate failure (README, Build step 6)

On 2026-12-13 at 13:13:58 UTC I added `import pg from "pg";` at the end of `src/tools/list-orders.ts` (line 147) and ran the check. It printed:

```text
[A1 database driver] src/tools/list-orders.ts:147:import pg from "pg";
      Only src/db/tenant-db.ts may import a database driver. Use forTenant(...) or forEnvelope(...) from src/db/tenant-db.ts instead.
architecture check: FAILED, 1 violation(s) of ARCHITECTURE.md (rules A1 to A5).
```

Exit code 1. The file was restored from a copy (the same SHA-256 as before the edit), and the check passed again with exit 0. The edit was never committed.

## Database timeouts (decision D5)

- **Adopted:** a 10-second connect timeout on the tenant database client (`src/db/timeouts.ts`), with a Node test that a server which accepts the connection and never answers is given up on.
- **Not adopted:** a 30-second statement timeout. The connector role already has `statement_timeout = 5s` and `idle_in_transaction_session_timeout = 15s` (migration 0005, checked by `test/sales-tools.test.ts`), so 30 seconds would loosen it. Scripts and migrations keep their own 15-second connect timeout.

## Evals

The eval set, scorer and harness are built (`evals/`). With no `--run` the harness prints the plan and a worst-case cost; it makes no call. Both automated paths were run once on 17 December 2026 (UTC), each after owner approval, with Claude Opus 5.5 at medium effort, no retries, and an API key from a separate workspace limited to USD 6:

| Path | What it checks | Cases run | Passed | Cost | Results |
| --- | --- | --- | --- | --- | --- |
| Choice | The first tool picked; no tool runs | 30 | **27** (tool accuracy 0.90) | USD 1.40 | `evals/results/first-pass-choice-2026-12-17T01-54-40-071Z-adf30f.md` |
| Connector | Read-only calls to the live server through the MCP connector | 17 | **17** (tool accuracy 1.00) | USD 1.12 | `evals/results/first-pass-connector-2026-12-17T02-06-20-188Z-f4e916.md` |

The Console showed the same total, USD 2.53. The 13 cases that write or start a report are `not_run` on the connector path by design, so only the choice path covers them.

**The three misses, all on the choice path.** Expected answers and tool descriptions were not changed after the run.

| Case | Expected | What Claude did first | Reading |
| --- | --- | --- | --- |
| EV-11 | `approve_report` | `get_report_status` | The description says to check the report with `get_report_status` first |
| EV-27 | `submit_draft` | `view_draft` | The description says to confirm the contents first, and that `view_draft` shows them |
| EV-31 | `update_company_playbook` | Called no tool | The description asks for the whole playbook and the prompt gave two parts. The harness does not store the reply, so the reason is not confirmed |

The choice path scores only the first tool call, so a check before a write counts as a miss. The manual pass is where the full conversation can be checked.

**Isolation of the connector run.** It used a separate eval user, whose own company holds a copy of the synthetic demo sales, and a one-hour token with `stockroom:read` only. Before the run, that token listed only the eval company, and the server refused a write tool (`clear_draft`) with 403 `insufficient_scope`. Afterwards my company still had 74 orders and 11,061.00 revenue, and the eval company its 73 orders. The demo copy has no embeddings, so this run says nothing about the quality of search results.

**Tool-set review:** not done yet; it is my decision to make from these results and the manual pass.

## Live verification (Phase E3, 2026-12-13 UTC)

- **Without a token:** `POST /mcp` with no token, a fake bearer, Basic auth or an unsigned (`alg: none`) JWT, and `GET /mcp`, all returned 401 with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`. Protected-resource and authorization-server metadata returned 200 (PKCE `S256` only, client ID metadata documents supported), and the key set holds one public EdDSA key.
- **Known, unchanged from step 16:** a CORS preflight to `/mcp` gets 401, and `/mcp` responses carry no `nosniff`, frame or CSP headers. Assessed in Phase E3B (`OBSERVABILITY.md`): Claude and ChatGPT call `/mcp` from their servers and send no preflight, so this affects only browser-based clients, and the sign-in, consent and approval pages do send CSP (`frame-ancestors 'none'`), `nosniff` and `no-referrer`. No change made.
- **Bindings:** the deployed version's bindings match `cloudflare.config.ts` (commit e0dadf3).
- **claude.ai:** connected as "AUREX MCP - Step 17" after sign-up and consent. Sample sales were copied into the new company with `npm run seed:live` (142 flat rows, 73 orders). Read-only calls returned the expected data: one company (admin), 73 orders and 11,059.40 revenue, the five newest orders, and no policy documents. `start_sales_report` started one report run, which is waiting for approval (nothing published). The `bulk_import_orders` confirmation form appeared and was declined, so no order was imported.
- **Logs and traces:** recorded in `OBSERVABILITY.md` (Verified live): ten `tool_call` records, a `db.transaction` span under a `tools/call` span, and a `workflow.create` span. The report run's own `workflow_run` record was not found at first; a later search (Phase E3B) found it, with the same `requestId` and the start call's trace ID, so that finding is closed (probably a delay before the log appeared).
- **Queue live check (owner-approved, 2026-12-13 UTC):** one row, `E3B-Q-0001`, imported through the Step 17 connector after I typed IMPORT myself. The first attempt timed out because nobody answered the confirmation within 121 seconds; nothing was written, and I retried once. The consumer's `queue_message` record carries the tool call's `requestId` and trace ID as `producerTraceId` (attempts 1, ack), and its trace shows `queue.consume` with `db.transaction` spans. The company now has 74 orders; this one test order stays.
- **A deviation, recorded honestly:** the `start_sales_report` call in Phase E3 was a live write (it created a report run and a `reports` row) that had not been separately approved before it ran. It is left as it is: not approved, published, cancelled or deleted. It expires by itself after 7 days (about 2026-12-20). Since then, every live prompt names the tools it may call and says to change nothing, and read-only checks and writes are never mixed in one prompt.
- **Phase E3B (read-only):** one more claude.ai run limited to `list_my_companies`, `get_sales_summary` and `list_orders` (same data as before), a second trace of a tool call, dashboard metrics (82 invocations and 0 errors in 24 hours), the sensitive-data searches redone with controls, and the CORS and header assessment. Details in `OBSERVABILITY.md`.
- **Not done:** ChatGPT, the manual eval pass, and the final `claude.png` and `chatgpt.png` (the automated eval results they must show exist since 17 December). Supporting screenshots are kept outside the repository for now.

## Reflection

_To be written by me, in my own words, after the step is finished._

- **Learned:**
- **Hard:**
- **Next on my own:**
