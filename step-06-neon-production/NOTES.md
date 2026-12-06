Live MCP server: https://learn-mcp-step-06.shoaibstar876.workers.dev/mcp

# Step 06 notes: production data tools on Neon

## What I built

The step 05 sales server, made ready for real customers:

- **Hyperdrive.** The Worker reaches Neon only through the `HYPERDRIVE` binding. It has no connection string of its own and no `DATABASE_URL` secret. Query caching is **off**, because a cache keys on the SQL text and not on the company set in the transaction (lesson 19.9).
- **Two roles.** The Neon owner role runs migrations and seeds. `app_connector`, created in `db/migrations/0005_connector_role.sql`, is the only role the Worker uses. It has `NOBYPASSRLS`, no `CREATE` on any schema, `SELECT` on the ten business tables, `INSERT` only on `orders` and `order_items`, and no `UPDATE`, `DELETE` or `TRUNCATE`. It also carries a 5 s statement timeout. Its password is generated into the git-ignored credential file and set by `scripts/migrate.ts`.
- **Branches.** `step-06` is production, `step-06-dev` is used by `npm run dev`, and `step-06-test` is reset by every `npm test` run.
- **`forTenant(tenant, "read" | "write", fn)`** in `src/db/tenant-db.ts`. It opens a transaction (`READ ONLY` for read tools), sets the company from the verified token with `set_config('app.tenant_id', $1, true)`, runs the tool's queries and commits. Every tool uses it.
- **Row-level security** (`0006_row_level_security.sql`) is ENABLED and FORCED on all ten business tables: the five in `public` and the five old-spreadsheet tables in `staging`. Each table has one policy for all roles, with `USING` and `WITH CHECK` on `org_id = current_setting('app.tenant_id', true)`. With no company set, a query sees nothing.
- **New tools.** `list_orders` has date, customer and product filters, keyset cursor pagination (20 per page by default, 50 at most), and a total of all matching orders. `get_sales_summary` gives totals by month, product or customer, plus the period's totals. `create_order` validates every field, writes the order and its lines in one transaction, and copies the product's current `list_price` into `unit_price`. Its `order_ref` is the idempotency key, so the same order sent twice is recorded once.

## Choices I made

- **Planted-bug evidence.** Bug 1 is planted on `staging.sales_lines_1nf`. No tool reads that table, so the policy lock doesn't slow the other tests.
- **What Neon's owner role can do.** It has BYPASSRLS, so FORCE doesn't apply to it. The seed script relies on that, and it's why the Worker never uses that role.
- **No internal ids leave the server.** The identity sequences are shared by every company, so an `order_id` would hint at other companies' order volume. Pages use `(order_date, order_ref)` as the cursor instead.
- **The same "not found" for every company.** `create_order` gives the same message for a customer that doesn't exist and one that belongs to another company, because its queries never look outside the caller's company.
- **No rows in logs or errors.** Database errors log only the error code, and the tool returns a generic, retryable message.

## Which check catches which bug

| Planted bug | Data matrix (`test/data-matrix.test.ts`) | Query check (`test/query-check.test.ts`) | Catalog check (`test/connector-role.test.ts`) |
| --- | --- | --- | --- |
| 1. A policy with `WITH CHECK (true)` | **Caught**: the write matrix inserts a row for the victim company and it is accepted | not its job | **Caught**: `with_check` must equal `USING` on every table |
| 2. A query outside `forTenant` | **Caught**: row-level security fails closed, so the attacker's own 73 orders vanish and the positive control fails | not its job | n/a |
| 3. A tool query with no `org_id` filter | **Cannot catch it**: through `forTenant`, row-level security still hides every other company | **Caught twice**: the static rule finds no `org_id = $1`, and running the query as the BYPASSRLS owner for an empty company returns other companies' orders | n/a |

Each planted bug runs only inside a transaction that is always rolled back, or on a connection the Worker never uses.

## How to run it

```powershell
npm install
npm run migrate:dev      # once: connector role, RLS and password on step-06-dev
npm run dev              # local Worker; HYPERDRIVE points at step-06-dev as app_connector
npm test                 # resets step-06-test, runs 129 Vitest + 9 Node tests
npm run deploy
```

## Confirming requests go through Hyperdrive

Checked in the Cloudflare dashboard (Workers → Hyperdrive → `learn-mcp-step-06` → Metrics) on 6 December 2026 at 9:10 PM PKT, after the Claude and ChatGPT tests:

| Metric | Value |
| --- | --- |
| Total queries | 286 |
| Transaction queries | 161 |
| Cache-disabled queries | 50 |
| Uncacheable queries | 75 |
| Cache hits / misses | 0 / 0 |
| Cached bytes | 0 B |
| Uncached bytes | 42.75 kB |
| Query latency | 16 ms |
| Connection latency | 1 ms |
| Errors | 0 |

The live tool calls reached Neon through Hyperdrive, and nothing was served from a cache: hits, misses and cached bytes are all zero. `wrangler hyperdrive get` also reports `"caching": { "disabled": true }` and the user `app_connector`, so the Worker signs in as the role without BYPASSRLS.

## Practice

*(your answers, in your own words)*

## Reflection

- I learned how to connect an authenticated MCP server to Neon PostgreSQL through Cloudflare Hyperdrive and enforce tenant isolation using row-level security.
- The hardest parts were cursor pagination, separate tenant authentication and network-related test timeouts. I addressed them through live verification and controlled testing.
- Next, I want to improve my understanding of production database reliability, connection pooling and secure MCP applications.
