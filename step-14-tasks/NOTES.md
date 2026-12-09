**Live `/mcp` URL:** https://learn-mcp-step-14.shoaibstar876.workers.dev/mcp

# Step 14 notes: Long-running work with Tasks

**Deployed version:** `68298a05-681a-4096-9ee6-6cf5ed407d4b` (2026-12-09), compatibility date 2026-12-09, Cloudflare Workers Paid plan. Workflow `learn-mcp-step-14-sales-report` (class `SalesReportWorkflow`, version `6df27fa8-73c2-4e13-b9d7-87660940c242`).
**Live company:** "AUREX Step 14 Demo's company" (shared tier, row-level security), seeded once with the demo sales (11 products, 12 customers, 73 orders, 67 of them in 2026) on Step 14's own Neon branch (`step-14`). Step 14 has its own D1 database, KV namespace, two Hyperdrive configs (caching off), two queues, Workflow and Neon branches (`step-14`, and `step-14-test` for the tests). It shares none of them with Steps 00–13.

**Who did what:** Claude (Claude Code) planned and wrote the code, the migration and the tests, ran the tests, applied the migration, provisioned the Step 14 resources, set the secret, deployed, and ran the read-only server checks. I approved each phase, did every sign-in, ran the Claude and ChatGPT checks (through Claude in Chrome), took the screenshots, and do all the Git work and the submission myself. The Reflection is in my own words.

## What this step adds

| Tool or method | What it does | Annotations |
| --- | --- | --- |
| `generate_sales_report` | Starts a year-end sales report (1 to 24 months) as a Workflow run. A client that declares the Tasks extension (`io.modelcontextprotocol/tasks`) gets a task handle at once (`resultType: "task"`, `taskId` = the Workflow instance ID, `RPT-` + 32 hex). Any other client gets a run ID to follow with `get_report_status`. Linked to the `ui://stockroom/task-status.html` widget | write, not idempotent (each call starts a new run) |
| `tasks/get` | The caller's own task: `working`, `input_required` (with the confirmation request), `completed` (with the report, or an error result) or `cancelled`. Polling interval 5 s, kept for 7 days | read |
| `tasks/update` | Answers the confirmation for a report over 12 months. Accept sends the event to the waiting run; decline cancels the task and terminates the run | write |
| `tasks/cancel` | Marks the task cancelled first, then terminates the Workflow run. A repeated cancel finishes a termination that failed earlier, and does nothing for a run that has already stopped | write |
| `start_sales_report`, `get_report_status`, `approve_report` | Step 13's tools, unchanged: the fallback for clients without Tasks | as in Step 13 |

- **Task ID = Workflow instance ID**, 128 random bits, checked on every call against the caller's company **and** user: tasks belong to the user who started them. An unknown, expired, colleague's or other company's ID gets the same "Task not found" error.
- **Large reports ask first.** A report over 12 months waits in `input_required` (key `confirm-size-1`) for up to 24 hours. Without Tasks, the same tool returns `confirmation_needed`, and the run starts only on a second call with `confirm_large_report: true`.
- **Authority at run time:** before an accepted answer is sent, and again in the run's `apply confirmation` step, the starter's membership is re-checked in the database. A removed user's task is cancelled with a reason instead of continuing.
- **Migration `0012_report_tasks.sql`:** adds `months`, `is_task`, `confirm_state`, `input_key` and `task_expires_at` to `reports`, and two statuses: `awaiting_confirmation` and `cancelled`. Named CHECK rules tie them together. The connector role may UPDATE only `confirm_state` of the new columns. Applied to `neondb` and `stockroom_enterprise` on `step-14-test` and on `step-14`.
- **27 tools** in all (Step 13's 26 plus `generate_sales_report`).
- **CI:** `.github/workflows/step-14-ci.yml` runs the typecheck and the offline suites (`npm run test:ci`) on Node 24.23.0, never the Neon-backed tests.

## Tests

| Run | Where | Result |
| --- | --- | --- |
| Full Neon-backed suite, 18 files, `--maxWorkers=2` | `step-14-test` (endpoint `…dueans`, timeline `…b41068`) | **275 / 275 passed**, exit 0 |
| Typecheck | local | exit 0 |
| Offline suites (`npm run test:ci`): Workers runtime, 5 files | local, no database | 52 / 52 passed |
| Offline suites (`npm run test:ci`): Node | local, no database | 47 / 47 passed |
| Focused Tasks file `test/reports/report-tasks.test.ts` | `step-14-test` | 14 / 14 passed, exit 0 |

- **Order of the runs:** the 275 / 275 run came **before** the final cancellation fix. After the fix, typecheck, the offline suites and the 14 focused Tasks tests passed. The full Neon-backed suite was not run again after the fix.
- **The cancellation fix:** a repeated cancel used to call `terminate()` on a run that had already stopped, which Cloudflare refuses ("cannot terminate… finite state"), so a harmless retry logged a failure. Cancel now checks the run's status first and treats a finished run as stopped.
- **Parallel workers:** the first full run, with every file in parallel against the 1 CU test branch, lost database connections in 7 files (50 failures). With 2 workers, all 275 passed. `npm test` now runs the Neon-backed suite with `--maxWorkers=2`.
- **New in Step 14:**
  - `test/reports/report-tasks.test.ts` (14, on Neon, through the local Workflows engine): task start to completion; an 18-month report through `input_required` and `tasks/update`; decline; a duplicate update sends one event; cancel and repeated cancel; a termination that fails after the row is cancelled, then a retried cancel finishes it; another company's user and a colleague get "Task not found" from get, update and cancel; an expired task; no token (401); a user removed while the task waits in `input_required` (both paths); the fallback without Tasks (`-32021` for `tasks/*`); the two-call fallback for a long report.
  - `test/offline/tasks-protocol.test.ts` (15) and `test-node/report-tasks.test.ts` (11): the task result shapes and status mapping.
  - Inherited suites updated for the new columns and tool (connector role, tool lists, widgets).

## Live evidence (2026-12-09)

### Deployment checks

| Check | Result |
| --- | --- |
| `POST /mcp` without a token | 401, `WWW-Authenticate` points to `…step-14…/.well-known/oauth-protected-resource/mcp` |
| Protected-resource and authorization-server metadata | 200; every URL is on the Step 14 Worker; PKCE S256; client ID metadata documents supported |
| Connector role on `step-14` (both databases) | `app_connector`, no BYPASSRLS; of the new columns only `confirm_state` can be updated; no DELETE; 0 rows without a company |

### Client runs

Both clients were signed in as the admin of "AUREX Step 14 Demo's company" and asked for a 2026 report.

| Client | Report ID | Path | Result |
| --- | --- | --- | --- |
| Claude | `RPT-E9266037B598FA9B222564F635CEE360` | Fallback: run ID, followed with `get_report_status` | `awaiting_approval`: 67 orders, 2,241 units, USD 10,282.30 |
| ChatGPT (custom MCP server) | `RPT-1C2CC4D933E10989856E250DC9656D19` | Fallback: run ID, followed with `get_report_status` | `awaiting_approval`: 67 orders, 2,241 units, USD 10,282.30 |

- **Server check (read-only):** both report rows belong to this company, with `is_task = false`, 12 months, `awaiting_approval` and these totals. Each has its own Workflow instance, whose steps begin, read page 1, compute summary and save report succeeded, and which now waits for approval. Neither report is published.
- **Screenshots:** `claude.png` and `chatgpt.png` show the assistants' summary tables of the real tool results (company, role, report ID, path, status, totals), not the raw tool-call blocks. The server checks above confirm every figure in them.

### Native Tasks support

- **Verified in automated tests:** the task handle, `tasks/get`, `tasks/update` (confirmation), `tasks/cancel`, ownership and tenant isolation, and the removal check while in `input_required`.
- **Not observed in these two live client runs:** neither Claude nor ChatGPT declared the Tasks extension when it called `generate_sales_report`, so both got the report-ID fallback (`is_task = false` on both rows).
- **Client support matrix** (https://modelcontextprotocol.io/extensions/client-matrix, read 2026-12-09): the Tasks column is blank for Claude (web), Claude Desktop and ChatGPT. The page is community-maintained, so a blank cell is not proof either way. The step README notes that Anthropic announced Tasks as generally available in Claude on 2026-11-24 for some plans, still rolling out.

## Known limitations

- **Native Tasks is unproven live**, as above. The confirmation flow (`input_required`) and cancel were not exercised in either client.
- **The two live reports are not published.** If nobody approves them, they end `expired` after 7 days. Each waiting run counts toward Workflow storage until then.
- **The widget** (`task-status`) was not checked live in either client.
- **The full Neon-backed suite was not rerun after the cancellation fix.** Only the 14 focused Tasks tests ran against the database after it.
- **An empty first version exists.** Setting the secret before the first deploy made Wrangler create an empty Worker version (`665ece2f…`); the real deploy replaced it 46 seconds later.
- **No search embeddings for this company.** Its products were copied without embeddings, so `find_products` won't find them until `npm run embed` is run. Reports don't need them.
- **Log noise:** every request logs `postgres connection error { code: 'TypeError' }` when the connection closes after commit. It comes from code inherited since Step 06; every operation succeeded.

## Reflection

- **What I learned:** A client that supports MCP Tasks can follow a task handle. In our Claude and ChatGPT tests, both clients used a report ID and checked progress with `get_report_status`.
- **What was hard and how I got past it:** The first full test run had database connection errors. I checked which suites failed, then we reran the suite with two workers and all 275 tests passed.
- **What I will learn next on my own:** I want to test the confirmation and cancellation flows in a client that supports native MCP Tasks.
