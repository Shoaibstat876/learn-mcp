Live MCP server: https://learn-mcp-step-07.shoaibstar876.workers.dev/mcp

# Step 07 notes: multi-tenant MCP servers and databases

## What I built

- **Two tiers behind one tenant router.** Shared-tier companies use shared tables with row-level security (`HYPERDRIVE`). A dedicated-tier company gets its own Neon database, `stockroom_enterprise`, on the same branch (`HYPERDRIVE_ENTERPRISE`). `public.tenants` in the shared database records the tier; no row means shared. Tools never know which tier they run on.
- **One tenant context per request** (`src/tenant.ts`): user and company from the verified token, membership and role re-read from D1 on every call, tier read under RLS, plus a request id. If the tier can't be read, the request gets a 503 instead of a guess.
- **Tenant-scoped helpers for later steps:** `tenantKey()` (`org:<orgId>:...` KV keys), `tenantObjectName()` (Durable Object names) and `TenantEnvelope` (queue messages, Workflow runs, tasks, events).
- **Migration 0007** adds `tenants` and `company_settings`, both with RLS forced, a `tenant_isolation` policy, TRUNCATE revoked and column-level UPDATE only. CONNECT is revoked from PUBLIC. `npm run migrate:*` applies every migration to **every tenant database** on the branch, after checking the branch's timeline id.
- **Five company tools:** `list_my_companies` (companies, role and the current data tier), `get_company_settings` (cached in KV per company), and the admin-only `update_company_settings`, `invite_member` and `remove_member`. None takes a company or user id.
- **Invitations:** `/accept-invitation` accepts only a signed-in user whose verified email matches the invitation.

## Choices I made

- **Dedicated tier as a second database, not a second Neon project,** to stay inside the free plan. The same `app_connector` role (NOBYPASSRLS) is used for both, and RLS is forced in both.
- **The tier lives in the shared database under RLS; D1 stays auth-only.**
- **No switch-company tool.** A connection works in one company, chosen at sign-in; to change company the user reconnects.
- **Not built:** optional per-company SSO and a `close_company` tool.

## Tenant scoping in practice

The server never takes a company as input, so there is nothing for a cross-company request to name. When a user asks for another company's data, the tools return only their own company's data: an extra company argument is dropped by the input schema, not explicitly rejected. Explicit refusals happen elsewhere and are covered by the tests: connecting to a company you don't belong to, admin tools for members (403-style error), and any call after removal (401).

## Live verification (7 Dec 2026)

- Deployed version `1b8a6e62-d7ab-4df6-b5ba-eb85a6efd1dd`. Hyperdrive `learn-mcp-step-07` (neondb) and `learn-mcp-step-07-enterprise` (stockroom_enterprise), both as `app_connector`, caching disabled.
- Two fictional companies: **Harbor Wholesale** (shared) and **Summit Retail** (dedicated), 73 orders each. An owner-level check found Harbor only in the shared database and Summit only in the enterprise database (plus its one routing row in `tenants`).
- Summit's admin changed its currency to EUR; Harbor stayed USD.
- Screenshots: `claude.png` and `chatgpt.png` (Harbor: shared, USD, Summit not visible), `claude-summit.png` and `chatgpt-summit.png` (Summit: dedicated, EUR, Harbor not visible). In each, the cross-company question got only the caller's own data, with no explicit rejection.

## Tests

`npm test` on the step-07-test branch: **171 passed, 0 failed, 0 skipped** (161 Vitest + 10 Node runner). Details and the TypeError log finding are in TENANCY.md.

## Practice

*(your answers, in your own words)*

## Reflection

- I learned how to run shared and dedicated tenancy in one MCP server: shared tables under row-level security for most companies, and a company's own database behind a second Hyperdrive config, chosen per request by a tenant router.
- The hard part was making isolation the backend's job, not the AI's: the company comes only from the verified token and RLS holds even without a WHERE clause, so asking Claude or ChatGPT for another company's data returns only the caller's own. I proved it with the cross-tenant tests and live checks with two companies.
- Next, I want to learn how per-company state stays consistent everywhere, as the settings Summit changed in Claude did in ChatGPT, starting with tenant-scoped caching and Durable Objects.
