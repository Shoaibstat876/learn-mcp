# Step 11 notes: Durable Objects

**Live `/mcp` URL:** https://learn-mcp-step-11.shoaibstar876.workers.dev/mcp

**Deployed version:** `f1a26ee5-3bd7-462a-b770-05eeb449f5f8` (2026-12-08), compatibility date 2026-12-08, Cloudflare Workers Paid plan.
**Live company:** "AUREX Step 11 Alpha's company" (shared tier, row-level security), seeded once with the demo sales (73 orders) on Step 11's own Neon branch (`step-11`). Step 11 has its own D1 database, KV namespace, two Hyperdrive configs (caching off) and Neon branches (`step-11`, and `step-11-test` for the tests). It shares none of them with Steps 00–10.

## What this step adds

A `UserState` Durable Object (SQLite-backed), one per signed-in user in their company, named `org:<orgId>:user:<userId>` by `tenantObjectName()` from the verified token, never from tool input.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `add_to_draft` | Adds a product and quantity to the user's draft (and sets the customer). The same product in any case adds to its line. At most 25 lines | write, not idempotent |
| `view_draft` | Shows the draft, its ref and when it expires | read-only |
| `clear_draft` | Discards the draft | destructive, idempotent |
| `submit_draft` | Records the draft as a real order in Neon through `create_order`'s own logic (one transaction, row-level security). The draft's ref (`DRAFT-` plus 16 hex characters) is the `order_ref`, so a repeat submit never records it twice | write, idempotent |

- **Rate limit:** at most 20 write calls per user per minute (sliding window), checked first in all nine write tools, before they do anything. Calls past the limit get a clear, recoverable error ("Rate limit reached … Try again in N seconds"). Read-only tools are not counted. The check lives in the user's object, which handles one call at a time, so the count is exact even for simultaneous calls.
- **Alarm:** a draft left untouched for 24 hours is cleared. Old write times are pruned, and an object with nothing left empties its storage.
- **No line is lost when you add while submitting:** after the order is saved, `settleSubmitted` removes from the draft exactly the lines that were recorded. Anything added during the submit stays, in a draft with a new ref. When a second submit finds the order already saved, it reads that order's lines back from Neon and settles the draft the same way.

## How to run it

Run these from `step-11-durable-objects/`. The git-ignored `.dev.vars`, `.env.test` and `.env.live` files must exist; `.dev.vars.example` shows the local values.

| Command | What it does |
| --- | --- |
| `npm install` | Installs the dependencies |
| `npm run dev` | Runs the Worker locally at `http://localhost:8787/mcp` |
| `npm test` | Runs the Workers-runtime tests and the Node tests (against the `step-11-test` branch) |
| `npm run test:state` | Runs only the Durable Object tests, offline |
| `npm run typecheck` | Type-checks the code |
| `npm run deploy` | Deploys `learn-mcp-step-11` |

## Tests (2026-12-08, `step-11-test` Neon branch only)

| Suite | Command | Tests | Result |
| --- | --- | --- | --- |
| Workers runtime (Vitest, 15 files) | part of `npm test` | 228 | 228 passed |
| Node (migration runner, dates and identity, search, widgets) | part of `npm test` | 28 | 28 passed |
| **Independent total** | `npm test` | **256** | **256 passed** |
| Durable Object suite alone, with no database | `npm run test:state` | 14 | 14 passed. These are the same 14 tests as `test/state/user-state.test.ts` inside the 228, run offline. They are not extra tests |

- **New in Step 11:** 21 of the 228 (Step 10 had 207).
  - `test/state/user-state.test.ts` (14): object names and isolation between companies and users, the draft, the 25-line cap, exactly 20 of 30 simultaneous calls allowed, the sliding window, the alarm, and 3 settle tests.
  - `test/draft-tools.test.ts` (7): the full flow over `/mcp`, rollback on an unknown product, missing customer, a submit racing two additions (3 rounds, nothing lost), 3 simultaneous submits plus a retry giving exactly one order, all nine write tools refused at the limit while reads still answer, and the refusal message.
- **Tenant isolation:** the cross-tenant suite (`test/tenancy/cross-tenant.test.ts`, 24 tests) and `test/tenant-isolation.test.ts` (16 tests) still pass. A test names one user id in two companies and checks that the two objects share neither the draft nor the rate limit.
- Phase C, before the race fix, had 252 tests. The race fix added 4 (3 settle tests and 1 race test), giving 256.

## Live evidence (2026-12-08)

### MCP Inspector 2.18.0 (CLI), signed in as AUREX Step 11 Alpha (admin)

| Check | Result |
| --- | --- |
| `/mcp` without a token | 401 with a `WWW-Authenticate` pointer to the protected-resource metadata |
| `tools/list` | 21 tools |
| Draft built over separate calls | `add_to_draft` Black Tea 1kg × 2, then Matcha Powder 100g × 1 (Harbor Mart). `view_draft` showed both lines under ref `DRAFT-A5F78DAF06FE4A9F` |
| `submit_draft` | Recorded the order worth 25.10 (Black Tea 2 × 7.80, Matcha 1 × 9.50) and cleared the draft |
| `submit_draft` again | "You have no draft order to submit." Orders went from 73 to 74, so no duplicate |
| Read tools after the write limit was reached | `view_draft` answered normally |

### Rate limit under simultaneous calls

Two bounded runs of `clear_draft` (a write that changes nothing when there is no draft) from one user:

| Run | Calls | Allowed | Refused with "Rate limit reached" | Failed before the rate-limit check |
| --- | --- | --- | --- | --- |
| 1 | 25 at once | 20 | 0 | 5 |
| 2 (after a 65-second wait) | 15 at once, then 10 at once, all within 48 seconds | 20 | 2 ("Try again in 24 seconds", "… 26 seconds") | 3 |

In both runs exactly 20 calls got through, and none past the limit.

**The failures were not rate-limit refusals.** Those 5 (run 1) and 3 (run 2) calls failed earlier, while the server was loading the user's company from the database, with the recoverable error "The server could not load your company just now. Try again in a moment." (JSON-RPC -32603). They never reached the Durable Object, took no write slot and changed nothing. The cause has not been confirmed. The likely candidates are the connector role's 20-connection limit and short delays in Hyperdrive or Neon when calls arrive in a burst. Normal use in Claude and ChatGPT, where calls come one after another, did not hit it in these checks.

### Client evidence summary

| Client | Draft over several messages | Submit | Rate-limit error | File |
| --- | --- | --- | --- | --- |
| Claude (claude.ai, custom connector "AUREX MCP - Step 11") | Pass | Pass | **Pass**: the refusal was shown | `claude.png` |
| ChatGPT (Plugins, custom MCP server "AUREX MCP - Step 11") | Pass | Pass | **Not shown** in two attempts. ChatGPT's own result was "Inconclusive" (below) | `chatgpt.png`, `chatgpt-rate-limit-retest.png` |

### Claude (claude.ai, 2026-12-08, about 21:30–21:39 PKT)

- The connector shows as "Connected" to `https://learn-mcp-step-11.shoaibstar876.workers.dev/mcp`, with `add_to_draft`, `clear_draft` and `submit_draft` listed among its write tools.
- The draft `DRAFT-02EAC3E22B8F496D` for Harbor Mart was built over separate messages (Black Tea 1kg × 2, then Matcha Powder 100g × 1) and submitted: 15.60 + 9.50 = **25.10**, dated 2026-12-08. The draft was empty afterwards.
- Rate limit: Claude made 21 `clear_draft` calls and reported 20 allowed, 1 refused and no other failures. It quoted the server's refusal word for word: "Rate limit reached: you can make at most 20 changes per minute, and nothing was done this time. Try again in 36 seconds; retrying sooner will fail the same way. Read-only tools still work." `view_draft` still worked after that.
- The 20/1 split is Claude's own count. It was not cross-checked in server logs, but the quoted refusal can only come from the server's rate-limit check.

### ChatGPT (2026-12-08, about 21:42–21:54 PKT)

- The plugin "AUREX MCP - Step 11" is listed under Plugins, Created by you. ChatGPT asked permission before calling its Clear Draft tool.
- The draft `DRAFT-E0E9676D47674A9C` for Harbor Mart kept its ref across calls (Black Tea 1kg × 2, then Matcha Powder 100g × 1). It was submitted once: 15.60 + 9.50 = **25.10**, dated 2026-12-08, with no duplicate. `view_draft` then returned `exists: false`.
- **Rate limit not shown in ChatGPT (two attempts, both inconclusive):**

  | Attempt | What ChatGPT ran | ChatGPT's result |
  | --- | --- | --- |
  | 1 (about 21:54) | 21 `clear_draft` calls. ChatGPT stopped after 19 and ran the last 2 separately | 21 successful, 0 rejections, "Inconclusive" |
  | 2 (retest) | Batch 1: 15 calls ("Worked for 39s"). Then, in a second message, batch 2: 6 calls and a `view_draft` ("Worked for 15s") | 15/15, then 6/6: 21 successful, 0 rate-limit rejections, 0 unexpected failures. `view_draft` worked and the draft was empty. ChatGPT itself said "A shared 60-second execution window was not verified." |

  **Why there was no refusal.** The limit refuses a 21st call only when the previous 20 calls all fall within the 60 seconds before it.
  - The retest's screenshots were taken at 22:09:01, after batch 1, and at 22:09:37, after batch 2.
  - That puts the first call to the 21st at no less than about 54 seconds apart, and possibly more.
  - "Worked for 39s" is ChatGPT's whole turn, including its own thinking time, not the exact span of the calls.
  - So it was not shown whether all 21 calls landed within one minute. 0 refusals is consistent with them spreading past 60 seconds.

  **Server logs.** The Worker has observability logs on, but they were **not read**. Wrangler only streams live logs (`wrangler tail`), and stored logs are reachable only in the Cloudflare dashboard or through its API with a token. So the server-side call times are **not verified**.

  **Conclusion.** The ChatGPT screenshots do **not** show the rate-limit error. They show no fault in the limit either: the refusal is shown live in Claude and the MCP Inspector, and the automated tests show exactly 20 of 30 simultaneous calls allowed. ChatGPT runs long tool sequences in batches across turns, which made a 21-call burst within one minute impossible to confirm there. Screenshots: `chatgpt.png` (first attempt) and `chatgpt-rate-limit-retest.png` (retest).

### Live database check (2026-12-08, read-only transaction on the `step-11` branch)

The endpoint (…aajn1h) and timeline (…5f40be) match `.env.live`. The transaction was rolled back and nothing was written.

| Check | Result |
| --- | --- |
| Orders in "AUREX Step 11 Alpha's company" | **76** = 73 seeded + 3 submitted drafts |
| Draft orders recorded | `DRAFT-A5F78DAF06FE4A9F` (MCP Inspector), `DRAFT-02EAC3E22B8F496D` (Claude), `DRAFT-E0E9676D47674A9C` (ChatGPT). All three are in this company only, for Harbor Mart, dated 2026-12-08, with Black Tea 1kg 2 × 7.80 and Matcha Powder 100g 1 × 9.50 |
| Duplicate `order_ref` values in any company | **0** |

The branch also holds the companies inherited from the `step-10` branch it was created from. Their order counts were not changed by Step 11's checks.

### Original evidence

The originals are kept unchanged outside the repo in `04-Verification/step-11/`:

- **Claude:** `claude-connected.png`, `claude-order-submission.png`, and `claude-rate-limit-summary.png`. The last one was recovered from the Windows Screenshots folder (21:39).
- **ChatGPT:** `chatgpt-plugin.png`, `chatgpt-permission.png`, `chatgpt-draft-created.png`, `chatgpt-draft-persistence.png`, `chatgpt-order-submission.png`, and `chatgpt-rate-limit-summary.png`. The last one was recovered from the Windows Screenshots folder (21:54).
- **ChatGPT retest:** `chatgpt-retest-batch1.png` (22:09:01) and `chatgpt-retest-batch2.png` (22:09:37), both from the Windows Screenshots folder. In the repo, they are combined in `chatgpt-rate-limit-retest.png`.

The two committed images are made from these:

- **`claude.png`:** the order submission (cropped to the chat), then the summary with the refusal quote.
- **`chatgpt.png`:** draft persistence, order submission and the summary.

## Known limitations

- A burst of simultaneous calls can fail at the company lookup (above). The failure is safe and recoverable, but not yet fixed.
- The rate-limit error was not shown in ChatGPT in two attempts (see above), and the server-side call times were not checked in the logs. The error was shown in Claude and in the MCP Inspector.
- The 24-hour alarm was proven by the automated tests (`runDurableObjectAlarm`), not waited for on the live server.
- The live deployment has one company and one user, so cross-company isolation of drafts and limits is proven by the tests, not shown live.
- The MCP Inspector's token was kept in an encrypted file store and deleted after each run.

## Reflection

- **What I learned:** I learned how Durable Objects store draft orders between requests and how rate limiting protects the server from excessive write operations.
- **What was hard and how I got past it:** The hardest part was testing rate limiting in Claude and ChatGPT. I compared automated tests, Inspector results and live client responses to understand the limitations.
- **What I will learn next on my own:** I want to learn more about concurrent requests, database connection pooling and reliable state management.
