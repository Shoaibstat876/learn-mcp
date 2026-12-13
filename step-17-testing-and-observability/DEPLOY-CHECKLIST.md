# Step 17 deployment checklist (read-only plan)

Prepared 13 December 2026 in Phase C2. **Nothing here is approved or done.** Provisioning, secrets, the deploy, CI on GitHub and every paid eval each wait for your explicit approval. This replaces the checklist copied from Step 16, whose original stays unchanged in `step-16-security-hardening/`.

## 0. Before anything is created

- [ ] Working tree reviewed and committed in GitHub Desktop (Phase C2 changes). Rules and the code they govern go in **separate** commits (`ARCHITECTURE.md`).
- [ ] `npm run typecheck`, `npm run check:architecture` and `npm run test:ci` pass (verified locally on 13 December 2026: exit 0, 228 + 95 tests).
- [ ] Decide the Neon branches (not created yet; a spending decision for the project owner). The proposed architecture keeps two separate branches: `step-17` (live, from `step-16`, so Step 16 stays gradable) and `step-17-test` (the test target, so the suite's resets never touch live data). CI and local validation use disposable Postgres (`npm run test:db:local`), which proves the code and the guards but is **not** Neon: the timeline check, TLS to Neon and Hyperdrive are verified only on `step-17-test` (TEST-PLAN.md section 2). **Estimate: about USD 1.50 per additional branch-month, so about USD 1.50 a month for one extra branch and about USD 3 a month for both.** Check Neon's current pricing page before creating them.
- [ ] D1 count below the free plan's 10 databases, or a plan for one (`docs/costs-and-cleanup.md`).

## 1. Resources to create (all Step 17's own)

`cloudflare.config.ts` holds all-zero placeholders; each is replaced only after its resource exists.

| # | Resource | Name / source | Who |
| --- | --- | --- | --- |
| 1 | Neon branch (live) | `step-17`, child of `step-16`, its own compute endpoint | Claude (neonctl), you approve |
| 2 | `.env.live` | `LIVE_DATABASE_URL`, `LIVE_ENTERPRISE_DATABASE_URL`, `LIVE_NEON_TIMELINE_ID`; git-ignored | Claude writes it without printing values |
| 3 | Live preflight and migrations | the timeline differs from every other step's; `npm run migrate:live -- status`, then `-- --confirm` | Claude, you approve |
| 4 | D1 sign-in database | `learn-mcp-step-17-auth`; migrations `--local` first, then remote by database ID | Claude, you approve |
| 5 | KV namespace | `learn-mcp-step-17-settings` | Claude |
| 6 | Hyperdrive, shared and enterprise | `step-17` branch, role `app_connector`, **caching disabled** | see section 2: never with the password on a command line |
| 7 | Queues | `learn-mcp-step-17-order-imports`, `…-dlq`, `learn-mcp-step-17-events`, `…-dlq` (none shared with Steps 12 to 16) | created by the deploy |
| 8 | Durable Object, Workflow | `UserState` (sqlite), `learn-mcp-step-17-sales-report` | created by the deploy |

## 2. Hyperdrive without a password on any command line

`npx cf hyperdrive create` (cf 1.1.0) takes the database password only as `--origin-password` or inside `--body`, so it would sit in the process arguments, where other programs and shell history can see it. You decided against that. The recommended route, **not built yet and not to be run before approval**:

1. You create a **dedicated API token** in the Cloudflare dashboard: account-scoped to your bootcamp account only, permission **Hyperdrive Write** (the only one the create endpoint accepts), with a short expiry. You revoke it when both configs exist. Claude never sees it and does not reuse `cf`'s own sign-in token.
2. A small Node script, run in your own terminal, asks for that token with hidden input, reads the connector connection string from the git-ignored `.env.live` inside the process, and builds the request body in memory: `name`, `origin` (`host`, `port`, `database`, `user`, `password`, `scheme: "postgresql"`), and `caching: { disabled: true }`.
3. It sends `POST https://api.cloudflare.com/client/v4/accounts/{account_id}/hyperdrive/configs` with `Authorization: Bearer <token>` through `fetch`, and prints only the new config's id and name. It never logs the body, and on an error prints the status and Cloudflare's error codes only.

The password then exists only in `.env.live`, in that process's memory and inside Hyperdrive, never in arguments, history, transcripts, Git or CI.

## 3. Secrets (production)

You run each command in your own terminal and paste a **new** value at its prompt (never Step 16's, never `.dev.vars`):

- `npx cf workers secrets update BETTER_AUTH_SECRET`, set before the first sign-in.
- `npx cf workers secrets update REQUEST_STATE_HMAC_KEY`; until it is set, every confirmed tool refuses.

The eval key (`ANTHROPIC_API_KEY`) is **never** a Worker secret: it lives only in the terminal that runs `npm run evals`.

## 4. Deploy (only when you say so)

- [ ] Placeholder IDs replaced; `git diff cloudflare.config.ts` shows only IDs.
- [ ] `npm run typecheck`, then `npm run deploy`. Record the version ID.

## 5. Post-deploy checks (recorded in NOTES.md)

| Check | Expect |
| --- | --- |
| `POST /mcp` with no token, and with a fake token | 401; `WWW-Authenticate` points at `…step-17…/.well-known/oauth-protected-resource/mcp` |
| A few tool calls from Claude and from ChatGPT | answers as in Step 16 |
| Logs for those calls (`npx cf o11y telemetry query`) | one `tool_call` record per call with `outcome` and no arguments, emails or tokens |
| A trace for one call | a `tools/call <tool>` span with a `db.transaction` span inside it |
| `bulk_import_orders` once | the consumer's `queue_message` record has the tool call's `requestId` and `producerTraceId`; whether the span link appears depends on Cloudflare's beta |
| Live logs (`npx cf observability tail`) | records appear as calls are made |
| Metrics | requests, errors and CPU time for the Worker |

## 6. CI (only when you approve a push)

- [ ] Push the branch to your fork. `.github/workflows/step-17-ci.yml` runs on every push: typecheck, architecture check, the offline suites, then the full database suite with the cross-tenant tests on disposable Postgres.
- [ ] Both jobs green. Screenshot the run for the submission checklist. Until then, CI is **unverified**.

## 7. Evals (only with a spending approval)

- [ ] A separate Claude Console workspace with its own spend limit, and a key for it in your terminal only (or `ant auth login`).
- [ ] `npm run evals -- --path choice --label first-pass` prints the plan and the worst-case cost (USD 3.63 for all 30 cases at Opus 5.5 and USD 2.06 for the 17 connector cases, if every call used its full 4,096 output tokens; a real run costs far less).
- [ ] Then the same with `--run`, `EVAL_ALLOW_PAID=yes`, `EVAL_BUDGET_USD` and `EVAL_MAX_CALLS`. Keep the first-pass result as it is.
- [ ] Connector path (17 read-only cases): an eval company on the deployed Worker with synthetic data, and the eval user's token in `EVAL_MCP_TOKEN`.
- [ ] Review the tool set from the results (you decide each change), then a `final` run.
- [ ] The manual pass in claude.ai or Desktop and in ChatGPT, pass or fail per case.

## 8. After the evidence (you do these)

- [ ] `NOTES.md`: first line the live `/mcp` URL; the checks above; eval results; **Reflection in your own words** as the last three lines.
- [ ] Screenshots `claude.png` and `chatgpt.png`: passing CI, eval results and a trace (crop anything private).
- [ ] Commit in GitHub Desktop, tag `step-17-done`, push, then update the form.
