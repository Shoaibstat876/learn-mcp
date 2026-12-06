# Step 04: Adding Authorization with Better Auth and D1 — Notes

**Live MCP URL:** https://learn-mcp-step-04.shoaibstar876.workers.dev/mcp

Status (2026-12-05): deployed (version `6c95cd9a-f051-44d0-9d86-f07423931087`), and signed in and used from Claude (Demo Alpha account) and ChatGPT (Demo Beta account). Each client saw only its own company's notes. Typecheck exit 0; tests 111/111. Commit and tag pending.

**Project defence video:** https://www.youtube.com/watch?v=GEJ3Xq6xoNM

## How to run it

From `step-04-auth/`:

1. `npm install`
2. Copy `.dev.vars.example` to `.dev.vars` and set a long random `BETTER_AUTH_SECRET` (never commit `.dev.vars`).
3. Apply the auth migration to the local D1: `npx wrangler d1 migrations apply learn-mcp-step-04-auth --local`
4. `npm run dev`, then connect a client or the MCP Inspector to `http://localhost:8787/mcp`. Claude can be tried locally; test ChatGPT against the deployed URL (its CIMD fetch can be bot-checked from `wrangler dev`).
5. `npm run typecheck` and `npm test` (tests run in the Workers runtime with local KV and D1, never the real ones).
6. Deploy with `npm run deploy` after the remote migration and the `BETTER_AUTH_SECRET` secret are in place.

## What I built

The Step 03 notes server, now behind OAuth sign-in:

- **Better Auth as the OAuth 2.1 server** (`src/auth/config.ts`), with its data in D1 (`learn-mcp-step-04-auth`, used only for auth). Plugins: `mcp()` from `@better-auth/mcp` (the OAuth server itself, not `oauthProvider()` as well), `cimd()` from `@better-auth/cimd` (Client ID Metadata Documents, profile `mcp-2026-07-28`), `jwt()` (signs access tokens, keys at `/api/auth/jwks`) and `organization()` (companies and roles).
- **Protected `/mcp`** (`src/index.ts`): `requireMcpAuth` checks the token's signature, issuer, audience (this server's `/mcp` URL) and expiry. With no token, or a bad one, it answers 401 with a `WWW-Authenticate` header that points to `/.well-known/oauth-protected-resource/mcp`.
- **Companies and roles:** every new user gets a personal company and is its `admin`. On each connection the user picks a company on `/select-company`. That company goes into the access token as `org_id`, and is re-checked against the membership table on every token issue, every refresh and every `/mcp` request (`src/tenant.ts`).
- **Per-user notes:** every KV key is `org:<orgId>:user:<userId>:note:<noteId>` in the Step 04 namespace `learn-mcp-step-04-notes`, and `list_notes` lists only that prefix. No tool, resource or prompt takes a user or company ID as input.
- **New admin-only tool:** `list_company_members` returns the company's people and roles; a `member` gets a clear 403-style error.
- **Sign-in pages** served by the Worker: `/sign-in` (with create-account), `/select-company` and `/consent`.

## How a client connects (observed in the server log)

1. The client calls `/mcp` with no token → **401**, with the discovery link.
2. It reads `/.well-known/oauth-protected-resource/mcp`, then the authorization server metadata.
3. The browser opens `/api/auth/oauth2/authorize` → `/sign-in`. The user signs in or creates an account.
4. `/select-company` → the user picks their company (`organization/set-active`).
5. `/consent` → the user allows the app (scopes `openid email offline_access profile`).
6. The client trades the code at `/api/auth/oauth2/token`, then calls `/mcp` with the token → **200**.

**Client registration:** ChatGPT identified itself with a Client ID Metadata Document (the consent page showed "chatgpt.com, verified by its domain"). Dynamic Client Registration stays on only as the fallback the spec allows, limited to public clients with https or loopback redirect URIs.

## Decision log

| Date | Decision | Why |
| --- | --- | --- |
| 2026-12-05 | `mcp()` as the only OAuth server, with `cimd()` and `jwt()` | The README and the 2026-07-28 spec: CIMD is preferred, and a second `oauthProvider()` would mean two authorization servers |
| 2026-12-05 | DCR kept as a fallback, limited to public clients with https or loopback redirects | Older clients may still need it; the limits stop confidential or odd redirect registrations |
| 2026-12-05 | Client-management routes and Better Auth's `/token` route switched off | The server does not need them, and by default any signed-in user could call them |
| 2026-12-05 | The company comes only from the verified token (`org_id`), chosen on `/select-company` | No tool argument can pick another company |
| 2026-12-05 | Membership and role re-read from D1 on every request | A removal or demotion takes effect on the next call, not when the token expires |
| 2026-12-05 | Rate limiting switched on explicitly, with counts in D1 | Better Auth only rate-limits when `NODE_ENV` is `production`, which a Worker does not set; memory would reset per Worker copy |
| 2026-12-05 | Resource list-changed notices removed | The in-memory notifier reaches every listener on a Worker copy, whatever their company, so it would leak another company's activity. Per-company notices need a Durable Object (step 11) |
| 2026-12-05 | Email and password sign-in with no email verification | A bootcamp limitation: test accounts only, and each new account reaches only its own company |
| 2026-12-05 | KV namespace and D1 database created by hand in the dashboard | My Wrangler login deliberately lacks those write permissions |
| 2026-12-05 | Live server log recovered from an already-running `wrangler tail` and saved in sanitized form | ChatGPT did not show its native tool panel, so a server-side record was needed (see Evidence) |

## Tenant isolation decision

Each note's KV key starts with the company and the user (`org:<orgId>:user:<userId>:note:...`), and both IDs come from the verified token, never from tool input. So a user can only ever list, read or delete keys under their own prefix. The live test shows it: Demo Alpha (Claude) and Demo Beta (ChatGPT) each called `list_notes` with no filter, and each got back only their own single note (`scanned_keys: 1`), even though both notes are in the same KV namespace.

## Evidence (5 December 2026)

### Live tool calls

| Client | Account | `list_notes` (no filters) result | Screenshot |
| --- | --- | --- | --- |
| Claude, connector "Stockroom notes step 04" | Aurex Demo Alpha | 1 note: `2699c7a5-a199-4778-95ee-1f3425d59f54`, account "Demo Alpha Traders", kind `call`, tags `pricing`, `follow-up`, follow-up 2026-12-11; `next_cursor: null`, `scanned_keys: 1`, `unreadable_count: 0` | `claude.png`: Claude's own "Used Stockroom notes step 04: List account notes" panel with the raw result |
| ChatGPT, plugin "AUREX MCP - Step 04 (diag)" | Demo Beta | 1 note: `0d9452f8-d99b-496f-86c6-fd17e7b234bd`, account "Demo Beta Wholesale", kind `call`, tag `isolation-test`; `next_cursor: null`, `scanned_keys: 1`, `unreadable_count: 0` | `chatgpt.png`: ChatGPT's reply with the JSON, cropped to remove browser tabs, URL bar, recorder badge and taskbar |

Nothing was created, changed or deleted during these screenshot runs.

**ChatGPT plugins:** my first ChatGPT plugin, "AUREX MCP - Step 04", showed "No tools available". The server log showed no requests from ChatGPT while I retried it, so I suspect a client-side discovery or cached-state issue in ChatGPT; the root cause is not established, because no log was running when that plugin was first created. I created a second plugin, "AUREX MCP - Step 04 (diag)", with the same URL and OAuth; it signed in and listed all 5 tools. Both plugins are kept.

### Live cross-company isolation tests

Two synthetic companies: Aurex Demo Alpha (Claude) and Aurex Demo Beta (ChatGPT), each the admin of its own personal company.

| Test | Who | Result |
| --- | --- | --- |
| B1 `list_company_members` | Beta | Only Beta listed. PASS |
| B2 `list_notes` | Beta | Empty (before Beta had a note); Alpha's note not visible. PASS |
| B3 `get_note` on Alpha's note id | Beta | "Note … was not found." PASS |
| B4 `create_note` | Beta | Created `0d9452f8…` (Demo Beta Wholesale) |
| A1 `list_notes` | Alpha | Only Alpha's note `2699c7a5…`. PASS |
| A2 `get_note` on Beta's note id | Alpha | "Note … was not found." PASS |
| A3 `delete_note` on Beta's note id | Alpha | `existed: false`; Beta then read its note back unchanged (7/7 fields). PASS |
| Member (non-admin) calls `list_company_members` | — | Not tested live (each test account is the admin of its own company); covered by the automated tests |

Every live window was bracketed by probe requests in the tail log, because `wrangler tail` sometimes silently reconnects.

### ChatGPT limitation and the server log

ChatGPT did not show its native tool-execution panel, so `chatgpt.png` shows ChatGPT's own write-up of the result, not the protocol message. To back it up I used the server's live log: a `wrangler tail learn-mcp-step-04` session was already running, and I saved a sanitized copy of it (only time, method, path, status, user-agent, whether an auth header was present, and cf-ray; no tokens, bodies, cookies, emails or query strings). It is kept outside the repo, with the other originals, in `04-Verification/Transcripts/STEP-04-wrangler-tail-sanitized-20261205.txt`.

What the log shows (UTC; local time is UTC+5):

| UTC | Request | Client |
| --- | --- | --- |
| 10:36:19 | `POST /api/auth/sign-up/email` → 200 | Browser (Demo Beta sign-up) |
| 10:36:56 | `POST /api/auth/organization/set-active` → 200 | Browser (company chosen) |
| 10:37:00, 10:37:12 | `GET /consent`, `POST /api/auth/oauth2/consent` → 200 | Browser (consent granted) |
| 10:37:17 | `POST /api/auth/oauth2/token` → 200 | `openai-connectors-oauth` |
| 10:37:19 | `POST /mcp` → 401 with no token, then 200 with a token | `openai-mcp` |
| 10:49:34 | `POST /mcp` → 200 | `openai-mcp` (the same second as the Beta note's `created_at`) |
| 11:18:23 | `POST /mcp` → 200, token present | `Claude-User` (matches the time of the Alpha `list_notes` run in `claude.png`) |
| 14:31:14 → 14:31:19 | Token refresh, then `POST /mcp` → 200, token present | `openai-mcp` (matches the time of the ChatGPT `list_notes` run in `chatgpt.png`) |

**Limit:** tail records no request bodies and the server writes no log lines. The log corroborates that authenticated HTTP requests reached `/mcp` and succeeded, when they happened, and which client sent them (by the user-agent the client reported). It does not by itself prove which MCP tool ran, its result, or which company or user made the call. Those come from the client screenshots; the log supports them with server-side timing, authentication and client identity.

### Sign-in screenshots (prepared for submission)

`claude-2.png`: the sign-in page served by this Worker (`learn-mcp-step-04…workers.dev/sign-in`, with `redirect_uri` pointing back to claude.ai), creating the Aurex Demo Alpha test account (`aurex-alpha@example.com`, password masked). Cropped to the address bar and the sign-in card only. It shows the start of Claude's sign-in; `claude.png` shows the same account using its notes afterwards. I have no screenshot of Claude's consent page.

`chatgpt-2.png`: the consent page served by this Worker (`learn-mcp-step-04…workers.dev/consent`, redirecting back to chatgpt.com): "Allow access? chatgpt.com, verified by its domain, wants to use your Stockroom notes on your behalf", scopes `openid email offline_access profile`. Cropped to the address bar and the consent card only. The server log shows this consent granted at 10:37:12 UTC, followed by the token exchange and the first authenticated `/mcp` call.

### Other sign-in screenshots (kept with the originals, outside the repo)

- ChatGPT plugin set up with this server's `/mcp` URL and OAuth.
- The Stockroom sign-in page, redirecting back to chatgpt.com.
- The "Allow access?" consent page: chatgpt.com, verified by its domain, scopes `openid email offline_access profile`.

Two other screenshots from the sign-up showed a browser password-save dialog with a password in plain text, so they are not used anywhere.

### Build checks

| Check | Result |
| --- | --- |
| Deploy | `learn-mcp-step-04`, version `6c95cd9a-f051-44d0-9d86-f07423931087`, 645.96 KiB gzip, startup 134 ms. Bindings: KV `NOTES` (`learn-mcp-step-04-notes`), D1 `DB` (`learn-mcp-step-04-auth`), var `BETTER_AUTH_URL`; secret `BETTER_AUTH_SECRET` uploaded without ever being printed or stored |
| Live checks before sign-in | Protected-resource metadata points to `/mcp` and `/api/auth`; auth server metadata supports CIMD, S256 PKCE only, `authorization_code` and `refresh_token`; `/mcp` with no token or a junk token → 401; `/api/auth/jwks` 200; client-management route → 404 |
| Typecheck | `npm run typecheck` (`wrangler types && tsc && tsc -p test`): exit 0, source and tests. The first full run failed in the test project only (`import.meta.glob` untyped); fixed by adding `vite/client` to `test/tsconfig.json` types, with no source change and no checks switched off |
| Tests | `npm test`: exit 0, **111/111 passed across 7 files**: auth flow, auth security (including CIMD redirect handling), tenant isolation (401 without a token or with a tampered token, cross-company and same-company isolation, the KV key shape, admin-only `list_company_members`, demotion and removal taking effect on the next call, no refresh after removal), notes safety, tools, resources and prompts, and statelessness |
| Secret audit | Clean: only test placeholders; `.dev.vars.example` has placeholders only; no `.dev.vars` on disk |

## Scope and limitations

- **No email verification.** Anyone can create an account; each account reaches only its own personal company. Test accounts only.
- **One company per user today.** The organization plugin supports more, but this step only creates personal companies; inviting colleagues comes later.
- **No resource list-changed notices** (see the decision log).
- **KV is eventually consistent.** A new note can take up to a minute to appear in `list_notes`.
- **SSO and Enterprise-Managed Authorization (optional build instruction 9)** were not built in this step.
- **Synthetic data only.** All accounts and notes are made up (Demo Alpha Traders, Demo Beta Wholesale).

## Reflection

- **What I learned:** In Step 04, I learned how OAuth authentication and tenant isolation work in an MCP server. I now understand how multiple companies can use the same server while keeping their data separate and secure. The server takes the company from the user's verified sign-in and checks their membership on every request, instead of trusting a company ID supplied by the AI. The practical testing with Alpha in Claude and Beta in ChatGPT helped me understand this concept more clearly.
- **What was hard and how I got past it:** The hardest part for me was connecting the MCP server with ChatGPT because the first plugin showed "No tools available." With AI assistance, I investigated the server logs and created a diagnostic plugin using the same MCP URL and OAuth configuration. The second plugin successfully discovered all five tools. This experience helped me understand the importance of troubleshooting, checking server logs and verifying results instead of making assumptions.
- **What I will learn next on my own:** I want to learn how Neon PostgreSQL uses Row-Level Security (RLS) to prevent different companies from accessing each other's data. I also want to understand how this approach differs from the KV-based tenant isolation we implemented in Step 04. I plan to explore the official documentation and build a small practical example to improve my understanding of database security and multi-tenant applications.
