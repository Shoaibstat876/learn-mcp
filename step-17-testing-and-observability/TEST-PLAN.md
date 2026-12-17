# Step 17 test plan

Status: **17 December 2026: implemented; verified locally and in GitHub Actions on disposable Postgres; deployed; both automated eval paths run once; not verified on Neon by the test suites; manual eval pass not done.** The plan came before the new tests (README, Build step 2); sections 4 to 6 record what was built and how far each item is verified. Counts marked *static* are `it(`/`test(` calls in the source, which undercount parameterised tests; the others come from Vitest's JSON report and Node's test runner. The test suites have not run on Neon.

## 1. Three layers and what each one catches

| Layer | How it runs | What it catches that the others don't |
| --- | --- | --- |
| **Unit** | Vitest in the Workers runtime (`vitest.offline.config.ts`, no database) and `node --test` (`test-node/`) | Pure logic: input schemas, CSV parsing, ranking, report totals, safe logging, the tenant helpers, Durable Object state, the protocol shapes. Fast, so it runs on every push |
| **Integration over MCP** | Vitest in the Workers runtime through `exports.default.fetch("/mcp")`, signed in through the real OAuth flow, against real Postgres with row-level security | Sign-in, validation, routing, scopes, the transaction and tenant setting, RLS, queue and Workflow paths: everything a handler-only test skips (practice question 2) |
| **Eval** | `npm run evals` against the deployed Step 17 Worker (Claude API), plus a manual pass in claude.ai or Desktop and ChatGPT | Whether the **model** picks the right tool, arguments and widget from our descriptions. Tests can't see this; a reworded description can break it while every test passes (practice question 1) |
| **Architecture check** | `scripts/check-architecture.sh` (CI and locally) | A change that crosses a boundary while every test still passes, for example a tool importing the database driver |
| **Observability** | Workers Logs and traces on the live Worker | What happened in production, when a client reports a problem no test predicted |

## 2. Where each suite runs

| Suite | Local | CI (every push) | Database |
| --- | --- | --- | --- |
| Offline Workers runtime (22 files, 228 tests; 209 in C1) | yes | yes | none: Hyperdrive points at `127.0.0.1:9`, never connected |
| Node (`test-node/`, 12 files, 104 tests need no database; 95 in C2, 51 in C1) | yes | yes | none |
| Node database tests (`migrate`, `dates-and-identity`, 10 tests) | yes: `npm run test:db:local` (disposable), or Neon `step-17-test` | yes, on CI Postgres | real Postgres |
| Database integration (24 files, 324 tests in Phase D1; 323 in Step 16) | yes: `npm run test:db:local` (disposable), or Neon `step-17-test` | yes, on disposable Postgres with pgvector (decision D1) | real Postgres |
| Architecture check (`npm run check:architecture`) | yes (Git Bash) | yes | none |
| Evals, automated (`npm run evals`) | by hand, before a release, after spending approval | no: needs an API key and costs money | choice path: none; connector path: the deployed Worker's eval company |
| Evals, manual | by hand | no | the deployed Worker |

**GitHub Actions (Phase D2).** Run [49127043201](https://github.com/Shoaibstat876/learn-mcp/actions/runs/49127043201), triggered by the push of cb4a1ed to `step-17-testing-and-observability` on 13 December 2026, passed both jobs with no step skipped (Ubuntu 24.04, Node 24.23.0). From the job logs and the uploaded report (`step-17-database-report`, `vitest-database.json`): offline Workers 22 files 228/228; Node 104/104; database suite 24 files 324/324, none failed or skipped; Node database tests 10/10; all 14 migrations applied to both disposable databases, identified as `ci-disposable`. The same counts as the local run. This is disposable Postgres in CI, not Neon.

The 32 tests in `test/state/read-limit`, `test/state/user-state` and `test/tenancy/tenant-helpers` run in both the offline and the database suites. Step 16 counted 593 executions and 561 unique tests. Step 17, measured in Phase D1 (13 December 2026): 228 + 104 + 324 + 10 = **666 executions, 634 unique tests**, all passed, none skipped.

**Local disposable database (Phase D1).** `npm run test:db:local` runs the same `test:db:ci` command on this machine against a throwaway container made by `scripts/local-db.ts` (`npm run db:local:up`, then `npm run db:local:down`): the image and digest CI pins, `127.0.0.1:55432` only, data on tmpfs, a non-superuser owner role, random passwords passed only through the environment or stdin. Its mode, `STOCKROOM_DB_TARGET_MODE=local-disposable`, is separate from CI's: it refuses to run on a CI runner, CI mode refuses to run off one, neither accepts the other's names or marker, and both refuse Neon variables and credential files. Without the variable, the Neon path and its timeline check are unchanged.

**Disposable Postgres is not Neon.** These pass on disposable Postgres but are only proved on Neon `step-17-test`: the timeline check in `verifyBranch` (the two `dates-and-identity` tests named after it run their disposable branch instead: the identity and marker check), `sslmode=verify-full` to Neon, Hyperdrive in front of the database, and Neon's own owner role (`neon_superuser`) as the migration owner.

## 3. Inventory and coverage

### 3.1 Tools (28)

RO means read-only (`readOnlyHint: true`); D means destructive, confirmed through elicitation or the browser approval (Step 16). Each tool is covered by at least one integration file (Step 16 source). The eval column is the Step 17 gap.

| Tool | Kind | Main existing tests | Eval needed |
| --- | --- | --- | --- |
| `answer_business_question` | RO | sales-tools, data-matrix, cross-tenant, tenant-isolation | yes |
| `compare_designs` | RO | sales-tools, data-matrix, cross-tenant, tenant-isolation | yes |
| `describe_schema` | RO | sales-tools, query-check, read-limit, cross-tenant | yes |
| `find_products` | RO | sales-tools, data-matrix, policy-search | yes |
| `get_company_settings` | RO | sales-tools, scope-demotion, cross-tenant | yes |
| `get_import_status` | RO | import-flow, browser-fallback | yes |
| `get_report_status` | RO | report-flow, report-tasks, tasks-protocol | yes |
| `get_sales_summary` | RO, widget `sales-chart` | sales-tools, orders-tools, widgets, cross-tenant | yes (widget) |
| `list_company_members` | RO | sales-tools, scope-demotion, cross-tenant, tenant-isolation | yes |
| `list_my_companies` | RO | sales-tools, audit, cross-tenant | yes |
| `list_orders` | RO | orders-tools, hardening, scopes, cross-tenant | yes |
| `list_recent_events` | RO | events-flow, events-protocol, cross-tenant | yes |
| `open_order_form` | RO, widget `order-form` | widgets, sales-tools, cross-tenant | yes (widget) |
| `search_sales_policy` | RO | policy-search, sales-tools | yes |
| `view_draft` | RO | draft-tools, read-limit | yes |
| `add_to_draft` | write | draft-tools, sales-tools | choice only |
| `submit_draft` | write | draft-tools, sales-tools | choice only |
| `create_order` | write | orders-tools, events-flow, user-state, cross-tenant | choice only |
| `invite_member` | write | sales-tools, cross-tenant | choice only |
| `update_company_settings` | write | sales-tools, cross-tenant | choice only |
| `start_sales_report` | write | report-flow, tasks-protocol | choice only |
| `generate_sales_report` | write (task), widget `task-status` | report-flow, report-tasks, widgets | choice only (widget in the manual pass) |
| `add_policy_document` | D | policy-search, hardening, confirmations, browser-fallback | choice only |
| `approve_report` | D | report-flow, hardening, confirmations | choice only |
| `bulk_import_orders` | D | import-flow, csv-import, hardening, untrusted-text | choice only |
| `clear_draft` | D | draft-tools, confirmations, browser-approval | choice only |
| `remove_member` | D | hardening, confirmations, service-identity, cross-tenant | choice only |
| `update_company_playbook` | D | skills, hardening, confirmations | choice only |

"Choice only" means the automated eval checks which tool the model picks but never runs it. The MCP connector run uses a read-only allowlist (decision D3), so no write or destructive tool can execute during an eval.

### 3.2 Other surfaces

| Surface | Existing tests | Step 17 gap |
| --- | --- | --- |
| Widgets `sales-chart`, `order-form`, `task-status` (`ui://` resources) | widgets (Workers), test-node/widgets | Manual pass checks they render in each client |
| Skills (shared and per company, `cacheScope: "private"`) | skills | none |
| Auth: sign-in, OAuth with PKCE, CIMD, token audience, scopes, consent refresh, rate limit | auth-flow, auth-security, token-audience, scopes, scope-consent-refresh | none |
| Tenant boundary (company only from the token, RLS per transaction, connector role without BYPASSRLS, dedicated tier) | cross-tenant (26 static), tenant-isolation (16), connector-role (13), data-matrix, tenant-helpers | **runs in CI on every push** (new) |
| Approvals: form elicitation, sealed `requestState`, browser fallback `/approve` | confirmations (21), browser-approval (12), browser-approval-five (10), browser-fallback, hardening | none |
| Durable Object `UserState` (drafts, read limit, events inbox, import watch) | user-state, read-limit, events-state, import-watch | span around the DO call (observability) |
| Queue consumers: imports, imports DLQ, events, events DLQ | import-flow (20), queue-consumer (13), events-flow (17) | trace correlation producer → consumer (new) |
| Workflow `SalesReportWorkflow`, Tasks, cancellation | report-flow (15), report-tasks (14), tasks-protocol (15) | span on Workflow start (new) |
| Events extension (`events/list`, `events/poll`) | events-protocol, events-flow, events-state | none |
| Audit log (one entry per tool call) | audit (12), hardening | none; the new tool-call log must not duplicate audit rows |
| Untrusted text and prompt injection | untrusted-text, injected-company-name, hardening | none |
| Error paths (validation, scope refused, tenant refused, unexpected) | input-validation, scopes, secret-safety, confirmations | the new log line records `outcome` and `errorType` for each (new) |

## 4. New tests in Step 17 (Phase C2)

All verified locally on 13 December 2026: offline Workers suite exit 0, 228/228; Node suites exit 0, 95/95.

| Test file | Layer | Tests | Proves |
| --- | --- | --- | --- |
| `test/offline/observability.test.ts` | offline Workers | 18 | One `tool_call` record for success, tool error, validation error, role, scope and rate-limit refusals, database failure and an unexpected exception; no arguments, email, token or secret in any line; audit entries unchanged and not duplicated; a throwing log sink changes nothing; trace ids validated, malformed ones dropped; the consumer logs the producer's trace and request ids |
| `test/offline/eval-tools.test.ts` | offline Workers | 1 | `evals/tools.json` equals the server's tools/list (drift fails and names the tools) |
| `test-node/architecture.test.ts` | Node (Git Bash) | 10 | The check passes clean code, fails each rule A1 to A5 on a fixture, and exits 2 on a missing folder or file, a failed search, or a positive check that finds nothing |
| `test-node/ci-database.test.ts` | Node | 14 | The CI database guard accepts only this run's loopback databases and refuses every unsafe or ambiguous target, with no secret in its messages |
| `test-node/ci-assert-report.test.ts` | Node | 4 | CI fails if a test fails or is skipped, no test ran, or a tenant-isolation suite is missing |
| `test-node/db-timeouts.test.ts` | Node | 2 | The tenant client gives up after its connect timeout on a server that accepts and never answers |
| `test-node/evals.test.ts` | Node | 14 | Case validation, scoring and failure classes, aggregation, redaction, cost and budget, the read-only allowlist, and that nothing is sent without every authorization (synthetic fixtures, labelled) |

Added in Phase D1, verified on 13 December 2026 (offline 228/228, Node 104/104, database 324/324 and 10/10):

| Test file | Layer | Tests | Proves |
| --- | --- | --- | --- |
| `test-node/local-database.test.ts` | Node | 9 | The local disposable guard accepts only its own complete set-up, refuses a CI runner, a missing run id, port 5432, any non-loopback host, Neon variables, credential files and a reused password, never accepts CI's names or marker (nor CI the local ones), and uses the image digest the workflow pins |
| `test/db-connection-log.test.ts` | database | 1 | A transaction that simply finishes and closes logs no `postgres connection error` (the Workers socket's close event was logged once per transaction: 1,892 lines in one run). Fails without the fix in `src/db/tenant-db.ts` |

The long-report, import, events and Workflow flows ran under the new connect timeout in Phase D1 (database suite, disposable Postgres) and passed. Still planned from C1 and **not written as dedicated tests**: "no duplicate audit rows" and "consumer records the ids" against real Postgres; the offline suite covers both against stand-ins, and `test/imports/import-flow.test.ts` checks the envelope's ids on real Postgres.

## 5. Eval set (built in Phase C2)

- `evals/cases.json` (version 2, Phase D2): 30 cases, 15 sales manager (admin) and 15 sales staff (member). Each has the prompt, expected tool (and any acceptable alternative), key arguments with matchers, the expected widget, the read-only flag and what a pass requires. **All 28 tools are the expected tool of at least one case**, and all four widgets appear; `test-node/evals.test.ts` pins both.
- Version 2 changed two cases before any eval was run: EV-02 (the second `get_sales_summary` case; EV-01 keeps the tool and the sales chart) became EV-31, `update_company_playbook` for the manager, an admin, with no confirmation token on the first call; EV-21 (the second `find_products` case; EV-20 keeps it) became EV-32, `start_sales_report` for staff, since any member may start a report and only `approve_report` needs an admin (`generate_sales_report` is also accepted). Both write, so neither joins the connector path's read-only allowlist. Version 1 (26 of 28 tools) is kept unchanged in `evals/cases.v1.json`.
- `evals/tools.json`: the server's own tools/list, generated offline and pinned by `test/offline/eval-tools.test.ts`.
- `evals/scoring.ts` (pure) and `evals/run.ts` (the paid run, only with `--run`, `EVAL_ALLOW_PAID=yes`, a budget, a call limit and a credential).
- Choice path: all 30 cases, no tool runs. Connector path: the 17 read-only cases, through the MCP connector with only 15 read-only tools enabled; the 13 write cases are recorded as `not_run`. Worst-case cost (plan only, nothing sent): USD 3.63 for the choice path, USD 2.06 for the connector path.
- First-pass results are kept as they are (`first-pass-*` files are never overwritten). Expected answers are not edited after a run to raise the score (decision D6). Both paths were run once on 17 December 2026 with Claude Opus 5.5 at medium effort: choice 27/30 (USD 1.40; misses EV-11, EV-27 and EV-31), connector 17/17 (USD 1.12). The misses are described in `NOTES.md` (Evals).

## 6. Requirement-to-evidence matrix

Source: `step-17-testing-and-observability/README.md` at upstream d1bb6dc (What you will build, Build steps 1 to 7, Submission checklist) and `SUBMITTING.md` section 9.

| ID | Requirement | Implementation | Verification | Evidence | Status (Phase E3B) |
| --- | --- | --- | --- | --- | --- |
| R1 | Fork synced with the bootcamp repo | Merge b368ef1 (Phase A1) | `git rev-list` upstream-only count 0 | Governance checkpoint | VERIFIED LOCALLY (merged and pushed in A1) |
| R2 | Step 16 copied as `learn-mcp-step-17` with its own resources | This folder; `cloudflare.config.ts` placeholders until provisioning | Typecheck, offline suite, no Step 16 resource ID in the folder | NOTES.md, deploy output | VERIFIED LIVE: own D1, KV, four queues and two Hyperdrive configs created in E2; IDs committed in e0dadf3; deployed bindings match the config |
| R3 | Unit tests in the Workers runtime with real bindings | `vitest.offline.config.ts` | Vitest JSON report | CI run | VERIFIED LOCALLY AND IN CI (228/228 in both; run [49127043201](https://github.com/Shoaibstat876/learn-mcp/actions/runs/49127043201)) |
| R4 | Integration tests over MCP as two users, proving one can't see the other's data | `test/tenancy/cross-tenant`, `test/tenant-isolation` | Local Neon run and CI Postgres run | CI run, NOTES.md | VERIFIED LOCALLY AND IN CI on disposable Postgres (cross-tenant 26/26, tenant-isolation 16/16, data-matrix 7/7, connector-role 13/13); NOT YET ON NEON |
| R5 | Cross-tenant suite in CI on every push | `.github/workflows/step-17-ci.yml` database job | CI log names the files and counts | `claude.png` or `chatgpt.png` shows passing CI | VERIFIED IN CI: the database job runs on every push; runs [49127043201](https://github.com/Shoaibstat876/learn-mcp/actions/runs/49127043201) and [49158591748](https://github.com/Shoaibstat876/learn-mcp/actions/runs/49158591748) (commit e0dadf3) passed. Supporting screenshots of run 49158591748 taken in Phase E3B and kept outside the repository; the submission screenshot is still to make |
| R6 | `evals/` with 30 prompts, expected tools, arguments and widgets | `evals/cases.json` | Schema check in Node tests | the file | IMPLEMENTED; VERIFIED LOCALLY AND IN CI (validation tests; cases version 2 covers all 28 tools) |
| R7 | `npm run evals`, choice only, from staging tools/list | `evals/run.ts` (tools from `evals/tools.json`, the server's tools/list generated offline and drift-tested) | Scorer tests; one paid run after approval | `evals/results/*` | RUN LIVE 17 December 2026: 27/30 passed, first-pass result kept (`first-pass-choice-2026-12-17T01-54-40-071Z-adf30f`). Definitions came from `evals/tools.json`, not fetched from the deployed server |
| R8 | Short read-only run through the MCP connector | same script, read-only allowlist | one paid run after approval | `evals/results/*` | VERIFIED LIVE 17 December 2026: 17/17 passed against the deployed Worker (`first-pass-connector-2026-12-17T02-06-20-188Z-f4e916`) |
| R9 | Results table | `evals/results/<label>-<path>-<run>.md`, written by each run | matches the result files | screenshot | VERIFIED: one table per run, committed in `evals/results/`; the screenshot is still to make |
| R10 | Tool-set review; the learner decides each change | NOTES.md section | the learner's recorded decisions | NOTES.md | NOT IMPLEMENTED (learner decides after results) |
| R11 | Manual pass in claude.ai or Desktop and ChatGPT, pass or fail, first and final | `evals/manual-*.md` | real client runs | screenshots, the files | NOT IMPLEMENTED (learner's manual pass) |
| R12 | Structured JSON log for every tool call, no secrets or full personal data | `src/observability/` wrappers | new offline tests | live log query output | VERIFIED LOCALLY AND LIVE: 13 `tool_call` records in Workers Logs (dashboard), with tool, ids, duration and outcome, and no arguments or results; sensitive-data searches redone in Phase E3B with controls over 24 hours, clean for the terms searched. Finding: Cloudflare's own request records keep client IP headers (OBSERVABILITY.md) |
| R13 | Workers Logs and traces on, custom spans around database, queue and Workflow | `cloudflare.config.ts` observability, spans | live trace query | trace screenshot | VERIFIED LIVE IN PART: logs and traces on; `db.transaction` under `tools/call` (two traces) and `workflow.create` under `tools/call`; the Workflow `workflow_run` record observed with the start call's `requestId` and trace ID (correction to Phase E3). Queue: owner-approved one-row import observed live (`queue.consume` span with `db.transaction`; `queue_message` with the tool call's `requestId` and `producerTraceId`, attempts 1, ack). Trace screenshots taken (supporting, outside the repository) |
| R14 | OBSERVABILITY.md | the file | read-through | the file | IMPLEMENTED; live results through Phase E3B recorded |
| R15 | ARCHITECTURE.md with the learner's rules | the file (learner decides each rule) | review | the file | IMPLEMENTED (A1 to A5 approved) |
| R16 | `scripts/check-architecture.sh`: names rule, file and line; fails on a missing folder or a failed search; says what it can't catch | the script | passes clean, fails the fixtures | CI log | VERIFIED LOCALLY AND IN CI (10 fixture tests; the check passed on Linux in run [49127043201](https://github.com/Shoaibstat876/learn-mcp/actions/runs/49127043201)) |
| R17 | Deliberate driver import fails the check, failure recorded, edit undone | temporary edit, never committed | run output | NOTES.md | VERIFIED LOCALLY (output captured, edit undone, never committed) |
| R18 | Rule and governed code never in one commit | commit plan | `git log` review | history | VERIFIED: the rules and their check are commit 561505b, apart from the code they govern (commit afb871a and later) |
| R19 | Deployed; `/mcp` works; logs, a trace and metrics shown with cf | deploy | `cf o11y telemetry query`, `cf observability tail` | output in NOTES.md | IN PART: deployed (version c3e48040); `/mcp` works from claude.ai; logs, traces and metrics read in the dashboard (metrics: 82 invocations, 0 errors in 24 hours) because the CLI commands return 403 (no observability scope on the CLI sign-in). Not shown with cf; the submission checklist asks for screenshots, not CLI output |
| R20 | Works in claude.ai or Desktop and in ChatGPT | live connectors | real calls | `claude.png`, `chatgpt.png` | IN PART: claude.ai verified (read-only calls in E3 and E3B, one report run, a declined import); ChatGPT NOT YET |
| R21 | Screenshots show passing CI, eval results and a trace from Claude or ChatGPT | capture | inspected for content and privacy | the files | IN PART: supporting screenshots of CI, the Claude run, tool_call records, two traces, the Workflow and metrics taken in Phase E3B (outside the repository); `claude.png` and `chatgpt.png` NOT YET |
| R22 | NOTES.md starts with the live `/mcp` URL; ends with three reflection lines in the learner's words | NOTES.md | review | the file | IN PART: starts with the live URL; reflection NOT YET WRITTEN (the learner's own words) |
| R23 | No secrets committed (`.dev.vars.example` only) | `.gitignore` | secret scan before commit | scan output | VERIFIED: secret scan of every committed file and of the CI logs found no secret (Phase D2) |
| R24 | Tagged `step-17-done`, pushed, form updated | Git, form | `git ls-remote` | receipt | NOT IMPLEMENTED |
