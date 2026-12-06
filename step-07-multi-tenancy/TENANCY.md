# TENANCY.md: how Stockroom keeps companies apart

Stockroom serves many small distributors on a shared plan and one large retailer that requires its own database. This record compares the isolation models, states the decision, maps every place the server touches company data, and records the cross-tenant test results.

## The three isolation models

| | Shared schema + RLS (pool) | Schema per tenant (bridge) | Database per tenant (silo) |
| --- | --- | --- | --- |
| Isolation | Row-level security on every row, set per transaction; one bad policy affects everyone | Separate tables per company; a wrong `search_path` leaks | Separate database; strongest short of a separate project |
| Cost | Lowest: one database for all | Low, but catalog bloat with many schemas | One more database (and Hyperdrive config) per tenant |
| Migrations | Once | Once per schema | Once per database, by script (`npm run migrate:*` runs every tenant database) |
| Noisy neighbours | Shared compute; per-company limits needed | Shared compute | Own data; same Neon compute on one branch, own project if needed |
| Backups and restore | Whole database; one company's restore is a filtered copy | Per schema possible | Per database, simple |
| Compliance | "Your data is in a shared table" is a hard sell to some buyers | Better | "Your own database" meets most data-separation clauses |

## Decision

- **Shared tier (default):** shared tables with row-level security forced on every business table, the company set per transaction from the verified token (step 06).
- **Dedicated tier (enterprise):** the company's own Neon database, `stockroom_enterprise`, on the same branch, reached through its own Hyperdrive config (`HYPERDRIVE_ENTERPRISE`). The same numbered migrations and the same row-level security apply there, so tool code is identical.
- **Where the tier is recorded:** `public.tenants` in the shared database (no row means shared). The Worker reads only its own company's row, under RLS; only the owner role (`seed:live -- <orgId> --dedicated --confirm`) writes it.
- **Schema per tenant:** not used. It adds migration work without the compliance answer a separate database gives.
- **Not automated:** moving a company between tiers. The seed script refuses it.

## Where the server touches company data, and how each gets the tenant

| Place | Tenant context |
| --- | --- |
| Every request to `/mcp` | `resolveTenant` (src/tenant.ts): user and company from the verified token, membership and role re-read from D1, tier read from `public.tenants`. Removed or demoted users lose access on the next call |
| Sales tools (`list_orders`, `get_sales_summary`, `answer_business_question`, `compare_designs`, `describe_schema`, `create_order`) | `forTenant` (src/db/tenant-db.ts) picks the database from the tier and sets `app.tenant_id` for one transaction |
| `get_company_settings`, `update_company_settings` | Neon `public.company_settings` under RLS; cached in KV under `tenantKey(ctx, "settings")` = `org:<orgId>:settings`, cleared on update |
| `list_company_members`, `list_my_companies`, `invite_member`, `remove_member` | D1 through Better Auth, always with the company and user from the tenant, never from input |
| Resources and prompts | None registered since step 05 |
| Logs | Error codes only; no rows, SQL or connection details |
| Later steps | `tenantKey`, `tenantObjectName`, `TenantEnvelope` (src/tenant.ts) |

No tool, resource or prompt takes a company or user id; `test/tenancy/` checks every input schema. So a cross-company request has nothing to name: an extra company argument is dropped by the input schema and the caller gets only their own company's data. It is scoped, not explicitly rejected. Explicit refusals are where a company can actually be chosen or a right is missing: connecting to a company you don't belong to, admin tools for members, and any call after removal.

## Sign-in and invitations

- A token speaks for one company, chosen at connect time. To work in another company, the user reconnects and picks it; there is no switch-company tool.
- **Invitation limit:** the server sends no email and does not verify addresses at sign-up. So `invite_member` returns a link the admin sends themselves, and an invitation is accepted only by a signed-in user whose **verified** email matches it (`requireEmailVerificationOnInvitation`). On this bootcamp server, an operator marks a test user verified by hand in the D1 Console (`UPDATE "user" SET "emailVerified" = 1 WHERE "email" = '...'`). A production server would send a verification email instead.
- Per-company SSO (optional) was not built.

## Test results

Full `npm test` on the step-07-test branch (both databases reset and migrated by the real runner after the timeline check), 7 Dec 2026: **171 passed, 0 failed, 0 skipped**.

| Suite | Tests | Result |
| --- | --- | --- |
| `test/tenancy/cross-tenant.test.ts`: shared vs dedicated company, every tool both ways, guessed ids, resource URIs, KV keys, RLS with the WHERE removed in both databases, fails closed, planted bug, CONNECT revoked, non-member company refused, reconnect to switch, member and demoted-admin refusals, invitations, removal | 24 | passed |
| `test/tenant-isolation.test.ts`, `test/data-matrix.test.ts` (every table and every tool, as another company) | 16 + 7 | passed |
| `test/connector-role.test.ts`, `test/query-check.test.ts` (connector privileges, column-level UPDATE, no TRUNCATE, query checks) | 13 + 6 | passed |
| `test/tenancy/tenant-helpers.test.ts` (`tenantKey`, `tenantObjectName`, envelope) | 6 | passed |
| `test/auth-security.test.ts`, `test/auth-flow.test.ts` | 45 + 13 | passed |
| `test/sales-tools.test.ts`, `test/orders-tools.test.ts` | 17 + 14 | passed |
| `test-node/` (migration runner across both tenant databases, timeline checks, live refused without `--confirm`) | 10 | passed |

The first run had three failures, all wrong test expectations rather than leaks: a tool-list assertion carried over from step 06 (7 tools, now 12), a cache test that compared against a hard-coded month the seed data did not have, and a reconnect helper that expected a consent screen Better Auth skips for an already-approved client. The fixed tests check more than before (all 12 annotations; the other company's real value before and after an update); none was weakened.

**Known log noise:** each database connection logs `postgres connection error { code: 'TypeError' }` from `src/db/tenant-db.ts`. A diagnostic in the Workers runtime showed the only event is `TypeError: This socket has been closed.`, fired **after** `client.end()` has completed, so no query or transaction is affected. The handler is kept as it is, so a real mid-query drop still shows in the logs.
