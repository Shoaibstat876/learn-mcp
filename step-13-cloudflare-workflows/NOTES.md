# Step 13 notes: Durable jobs with Cloudflare Workflows

**Live `/mcp` URL:** https://learn-mcp-step-13.shoaibstar876.workers.dev/mcp

**Deployed version:** `fbff7985-999e-4648-9739-f0feb68861e5` (2026-12-09), compatibility date 2026-12-09, Cloudflare Workers Paid plan.
**Live company:** "AUREX Demo Alpha's company" (shared tier, row-level security), seeded once with the demo sales (73 orders, 67 of them in 2026) on Step 13's own Neon branch (`step-13`). Step 13 has its own D1 database, KV namespace, two Hyperdrive configs (caching off), two queues, the Workflow `learn-mcp-step-13-sales-report` and Neon branches (`step-13`, and `step-13-test` for the tests). It shares none of them with Steps 00–12.

**Who did what:** Claude (Claude Code) planned and wrote the code, the migration and the tests, provisioned the Step 13 resources, ran the tests, deployed, and ran the Inspector checks and the read-only database checks. I approved each phase, did every browser sign-in, ran the Claude and ChatGPT checks myself, and do all the Git work and the submission myself. The Reflection is in my own words.

## What this step adds

| Tool | What it does | Annotations |
| --- | --- | --- |
| `start_sales_report` | Starts a year-end sales report for one year (2000–2100) as a Workflow run, and answers straight away with a run ID (`RPT-` + 16 hex). At most 5 open reports per company | write, not idempotent (each call starts a new run) |
| `get_report_status` | Status, stage and, once computed, the summary. Members see only their own reports, admins see every report in their company. A run whose Workflow failed, or that never started within 10 minutes, shows as `failed` | read-only |
| `approve_report` | Company admins only, and only for a report `awaiting_approval`. Sends the approval event to the run, which re-checks permissions and publishes | write, idempotent (a second approval changes nothing) |

- **The Workflow `SalesReportWorkflow`**, step by step:
  1. **begin**: the run row moves from `starting` to `running`.
  2. **read page n**: reads the orders in keyset pages of 500, at most 200 pages.
  3. **compute summary**: totals in cents, by month (12), the top 10 products and the top 10 customers.
  4. **save report**: re-checks that the starter is still a member, after locking the row.
  5. **wait for approval**: `step.waitForEvent`, for up to 7 days.
  6. **publish**: after the lock, re-checks that the approver is *still an admin* and the starter is *still a member*.

  An approval that never comes ends the report `expired`. A step that runs out of retries ends it `failed`.
- **Retries:** each database step retries up to 5 times (10 s, 20 s, 40 s …, exponential), with a 2-minute timeout per attempt.
- **Tenant envelope:** every run carries `{orgId, userId, requestId}` from the verified request, never from tool input. Each step checks the envelope against the report row before it touches data.
- **No orphaned reports:** the report row is written *before* the Workflow run is created. If creating the run fails, the row is marked `failed`. A row still `starting` after 10 minutes is shown as failed and swept on the next start.
- **Idempotency:** each write is a guarded UPDATE under `SELECT … FOR UPDATE`. A save only happens from `running`, and a publish only from `awaiting_approval`, so a retried step changes nothing the first attempt already changed.
- **Migration `0011_reports.sql`:** table `reports`, keyed by (company, run). Its CHECK rules tie the status to `finished_at`, the reason, the summary (at most 64 KB) and the approver. Row-level security is forced with the `tenant_isolation` policy, and TRUNCATE is not granted. The connector role gets SELECT and INSERT, plus UPDATE of only the status columns. Applied to both tenant databases (`neondb` and `stockroom_enterprise`) on `step-13` and `step-13-test`.
- **CI:** `.github/workflows/step-13-ci.yml` runs the typecheck and the offline suites (`npm run test:ci`) on Node 24.23.0, never the Neon-backed tests.

## How to run it

Run these from `step-13-cloudflare-workflows/`. The git-ignored `.dev.vars`, `.env.test` and `.env.live` files must exist; `.dev.vars.example` shows the local values.

| Command | What it does |
| --- | --- |
| `npm install` | Installs the dependencies |
| `npm run dev` | Runs the Worker locally at `http://localhost:8787/mcp` |
| `npm test` | Runs the Neon-backed tests (against `step-13-test`), the offline tests and the Node tests |
| `npm run test:ci` | Runs only what needs no database (what CI runs) |
| `npm run typecheck` | Type-checks the code |
| `npm run deploy` | Deploys `learn-mcp-step-13` and its Workflow |

## Tests (2026-12-09, `step-13-test` Neon branch only)

| Suite | Tests | Result |
| --- | --- | --- |
| Workers runtime, Neon-backed (17 files) | 261 | 261 passed |
| Workers runtime, offline: the database is unreachable on purpose (4 files) | 37 | 37 passed |
| Node (migration runner, dates and identity, search, widgets, CSV import, report summary) | 45 | 45 passed |
| **Total runs** (`npm test`) | **343** | **343 passed, 0 skipped** |

- The 343 runs are 323 distinct tests: 20 tests run in both Workers configurations.
- **New in Step 13: 18 tests.**
  - `test/reports/report-flow.test.ts` (13, on Neon, through the local Workflows engine):
    - the full flow over `/mcp`
    - the same totals with pages of 7 and of 1,000
    - a step that fails twice and then succeeds
    - a step that keeps failing
    - an approval that never comes
    - **the approver demoted** and **the starter removed** between approval and publish: the test holds the report's row lock while the real `approve_report` runs and the role changes, so the publish step's own check sees the change
    - another company's admin and a forged envelope
    - a failed Workflow creation
    - a stale start
    - repeated save and publish steps
  - `test-node/report-summary.test.ts` (5): cents arithmetic, ranking and ties.
- **Inherited suites updated for the new table and tools:** cross-tenant data matrix (a victim report), connector role, query check and the tool lists (now 26 tools).
- **First run:** 2 failures in the new test file. They came from my assumption, not the server code: the local engine reports a run paused in `waitForEvent` as `running`, not `waiting`. Those two checks now accept either; the checks that the report is `awaiting_approval` and unpublished did not change.

## Live evidence (2026-12-09)

### MCP Inspector 2.18.0 (CLI), real OAuth in Google Chrome

Each identity was confirmed with `list_my_companies` before it was used.

| Check | Who | Result |
| --- | --- | --- |
| `/mcp` without a token, or with a bad one | none | 401, with a `WWW-Authenticate` pointer to the protected-resource metadata |
| `tools/list` | Alpha (admin) | 26 tools |
| `start_sales_report` 2026 | Alpha (admin) | `RPT-2747024F789F304E`; `running` after 11 s, `awaiting_approval` after 21 s |
| `get_report_status` and `approve_report` on Alpha's run | Beta, admin of **another company** | Both refused: "No report … that you can see was found" / "… was found in your company. Nothing was approved." |
| `get_report_status` and `approve_report` on Alpha's run | Beta, **member** of Alpha's company | Status refused (members see only their own reports). Approval refused: "403 Forbidden: only company admins can approve reports." |
| `approve_report` | Alpha (admin) | Approval sent; `published` with 67 orders, 2,241 units, 10,282.30 |
| `approve_report` again | Alpha (admin) | Refused: "already published" |

Beta's membership in Alpha's company is a test row Claude added directly in Step 13's D1. Several browser sign-ins first came back as the wrong account or company, because of saved Chrome sessions. Each time the run stopped before any check ran, and the report was never approved early or started twice.

### Client evidence summary

| Client | Run | Result |
| --- | --- | --- |
| Inspector | `RPT-2747024F789F304E` | `published`, 67 / 2,241 / 10,282.30 |
| Claude | `RPT-ABB1487F4AA8A06B` | started, awaiting approval, approved, `published`, 67 / 2,241 / 10,282.30 (about 2 min) |
| ChatGPT (custom MCP server) | `RPT-1321C27B9391D65E` | started, `awaiting_approval`, approved in one call, `published`, 67 / 2,241 / 10,282.30 (about 3 min) |

Times are from the server's own timestamps and include the wait for my approval. Both clients were signed in as Alpha in "AUREX Demo Alpha's company", with 26 tools.

**About the screenshots:** `claude.png` and `chatgpt.png` show the assistants' summary tables of the real tool results, not the raw tool-call blocks. The live checks below confirm every figure in them.

### Live database and Workflow check (read-only transaction on the `step-13` branch)

- There are exactly **3 reports**, all in Alpha's company, all `published`, started and approved by Alpha (admin), 12 months each, with no reason recorded.
- Each report's totals equal a direct query over 2026's orders: **67 orders, 2,241 units, 10,282.30**.
- No other company has a report on the branch.
- `wrangler workflows instances` lists exactly these 3 runs, all **Completed**, each with the steps begin, read page 1, compute summary, save report, wait for approval, publish.

### Original evidence

- Screenshots in this folder: `claude.png`, `chatgpt.png`.
- Copies with SHA-256 hashes, the Inspector outputs, the database checks and the Workflow instance descriptions are kept outside the repo (`04-Verification\step-13\`).

## Known limitations

- **The role and the reports live in different databases** (D1 and Neon), with no shared transaction. The publish step checks the approver's role after it locks the report, right before it writes. A demotion that lands in the milliseconds between that check and the commit still lets the publish go through. Closing that gap would need both stores in one transaction.
- **Mid-run demotion and removal are not proven live.** They are proven in the Workers-runtime tests only. The live run proved the refusals before approval (another company, a member).
- **Retries, the persistent failure and the 7-day expiry are proven only with injected failures** (`mockStepError`, `forceEventTimeout`) on the local engine, not on the live server.
- **Wait cost:** a run waiting for approval uses no CPU but counts toward Workflow storage until it finishes or expires (7 days).
- **The dedicated tier was not exercised live.** Routing to the dedicated database is proven by the tests; the live company is on the shared tier.
- **Log noise:** every request logs `postgres connection error { code: 'TypeError' }` when the connection closes after commit. This comes from code inherited since Step 06; every operation succeeded.
- **Token handling:** the MCP Inspector's tokens were kept in an encrypted file store and deleted after each identity.

## Reflection

- **What I learned:** I learned how Cloudflare Workflows execute tasks step by step and wait for human approval before publishing a report. I also understood why checking the user's role again before publishing is important for security.
- **What was hard and how I got past it:** The hardest part was switching between the Alpha and Beta accounts because the browser kept using the previous login session. With Claude's guidance, I used a separate browser profile and verified that unauthorized users could not approve the report.
- **What I will learn next on my own:** I want to learn independently how Cloudflare Workflows handle failures, retries and timeouts, and how MCP Tasks can manage long-running operations reliably.
