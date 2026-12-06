# Step 05: Relational Databases and Normal Forms with Neon — Notes

**Live MCP URL:** https://learn-mcp-step-05.shoaibstar876.workers.dev/mcp

Status (2026-12-06): deployed (version `d5d3d6b8-ad23-49e8-a167-f2fb4570de50`). Signed in and used from Claude and ChatGPT: in both, the four read-only tool calls (`describe_schema`, two `answer_business_question` calls and one `compare_designs` call) returned the expected answers. Typecheck exit 0; tests 90 (Vitest, Workers runtime) + 9 (Node) passed against a real Neon test branch.

## How to run it

From `step-05-relational-databases/`:

1. `npm install`
2. Copy `.dev.vars.example` to `.dev.vars` and fill in the **dev** branch connection string (direct, pooling off) and a local `BETTER_AUTH_SECRET`. Tests read `TEST_DATABASE_URL` from `.env.test`, and the live migration reads `LIVE_DATABASE_URL` from `.env.live`. All three files are git-ignored, and each also records its branch's Neon timeline id (see the decision log).
3. `npm run migrate:dev` applies the four migrations to the dev branch (`npm run migrate:live -- --confirm` for the live `step-05` branch).
4. `npm run dev` for a local Worker, `npm test` for the tests, `npm run typecheck`.
5. After signing in, `npm run seed:live -- <orgId> --confirm` copies the demo sales into your own company, so your account has data to ask about.

## What I built

The KV notes tools from steps 2 to 4 are gone. The server now reads a sales database in Neon Postgres; D1 still holds only the sign-in data. Three new read-only tools, plus `list_company_members` from step 4:

| Tool | What it does |
| --- | --- |
| `describe_schema` | Lists the tables, columns and keys (design only, no rows), so the model can explain the schema. |
| `answer_business_question` | Answers one of ten fixed questions (`monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `unsold_products`, `largest_orders`, `monthly_order_count`), with an optional `from`/`to` date period and a `limit` of 1 to 24. |
| `compare_designs` | Runs the same question on the flat spreadsheet and on the normalized tables, and lists where they disagree and the anomalies the spreadsheet holds. |

Every query is fixed, parameterized SQL (`$1` is always the company from the verified token), and the connection is opened read-only (`default_transaction_read_only=on`, `statement_timeout=5000`), so even a bug in a tool cannot write. The model can never send SQL.

## From a flat spreadsheet to 3NF

Stockroom's sales history arrived as one flat sheet, `staging.flat_sales` (migration `0001`): 142 rows covering 73 orders, every column stored as text, with each customer and product repeated on every row. The sheet is kept, so `compare_designs` can show the difference. Each normal form is its own migration.

### 1NF: one value per cell (`0002_first_normal_form.sql`)

- **Rule:** every cell holds one value, and there are no repeating groups.
- **What broke it:** in 4 rows, `product_name`, `category_name`, `unit_price` and `quantity` each held a list separated by `;` (for example `Black Tea 1kg; Toothpaste 150g`). Every value was also text, so a price or a date could not be checked or added up.
- **Fix:** `staging.sales_lines_1nf` splits each list row into one row per product (`unnest` walks the four lists side by side, after a check that they have the same length), trims the values and gives each column a real type. That makes 147 lines, keyed by `(org_id, order_ref, product_name)`.

### 2NF: every column depends on the whole key (`0003_second_normal_form.sql`)

- **Rule:** with a composite key, every other column must depend on the whole key, not on part of it.
- **What broke it:** in the 1NF table, `order_date` and the customer columns depend on `order_ref` alone, and `category_name` depends on `product_name` alone. Only `quantity` and `unit_price` depend on the whole key (this product in this order).
- **Fix:** `orders_2nf` (keyed by the order), `products_2nf` (keyed by the product) and `order_lines_2nf` (the whole key). The sheet gave Instant Coffee two categories (`Beverages` on most rows, `Drinks` on a few), an update anomaly, so the product keeps the category most rows use.

### 3NF: no column depends on another non-key column (`0004_third_normal_form.sql`)

- **Rule:** each fact is stored once, in the table it describes; no non-key column depends on another non-key column.
- **What broke it:** in `orders_2nf`, the customer's name and city depend on the customer's email, not on the order. A customer who moved is stored once per order, so orders disagree: Harbor Mart shows both Karachi and Hyderabad. Category names were also repeated labels.
- **Fix:** five tables in `public`: `categories`, `customers`, `products`, `orders` and `order_items`. Harbor Mart's city comes from its latest order (Hyderabad, where it moved in July 2026). Matcha Powder 100g, which nobody has bought, can now be in the catalog: the flat sheet could not hold it (an insert anomaly). Corner Kiosk appeared in only one row, so deleting that order would have deleted the customer (a delete anomaly); now customers live in their own table. A check at the end of the migration confirms the same 147 lines, 73 orders and revenue to the cent (11,059.40), or the whole migration rolls back.

**The copy on purpose.** `order_items.unit_price` repeats a price that `products.list_price` also holds, which breaks 3NF deliberately: the price a customer paid is a fact about that sale and must not change when the catalog price changes.

**The company in every key.** Every table has `org_id` (the company from step 4) in its primary key, and every foreign key includes `org_id`, for example `(org_id, customer_id)` from `orders` to `customers`. So no row can point at another company's row, even by mistake.

**What the comparison shows.** The flat sheet totals 10,559.35, because a sum over the flat sheet must skip the 4 rows whose price cells hold lists; the normalized tables give 11,059.40, a gap of 500.05. The flat sheet also splits Harbor Mart across two cities and shows a stray `Drinks` category.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "sold as"

    categories {
        text org_id PK "company"
        integer category_id PK
        text name "UNIQUE per company"
    }
    customers {
        text org_id PK "company"
        integer customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    products {
        text org_id PK "company"
        integer product_id PK
        integer category_id FK "(org_id, category_id)"
        text name "UNIQUE per company"
        numeric list_price "CHECK >= 0"
    }
    orders {
        text org_id PK "company"
        integer order_id PK
        text order_ref "UNIQUE per company"
        integer customer_id FK "(org_id, customer_id)"
        date order_date
    }
    order_items {
        text org_id PK "company"
        integer order_id PK "FK (org_id, order_id)"
        integer product_id PK "FK (org_id, product_id)"
        integer quantity "CHECK > 0"
        numeric unit_price "price at the time of sale"
    }
```

## Decision log

- **node-postgres (`pg`), a direct connection, one client per request.** It is the driver Neon recommends with Hyperdrive (step 6), it runs in Workers, and opening and closing a client per request keeps no state in the Worker between requests. TLS is forced to `verify-full`.
- **A small migration runner in the project (`scripts/migrate.ts`).** Numbered SQL files, one transaction per file, a `schema_migrations` table with a SHA-256 of each file (an applied file that is edited is refused), and an advisory lock. Easy to read, and no extra tool to learn.
- **Three branches, three credential files.** `step-05` (live), `step-05-dev` and `step-05-test`. Before any change, the scripts check that the three files point at different endpoints **and** that the database reports the Neon timeline id recorded for that branch. The test reset also refuses a database holding any table this step did not create.
- **Tests on a real Neon branch, not a mock.** A mock cannot catch a wrong SQL statement. The test branch is reset and migrated with the real runner before each run.
- **Dates and money come back as text.** pg turns a Postgres `date` into a JavaScript `Date` in local time, which showed 2025-12-12 as 2025-12-11 in Pakistan (UTC+5). The SQL now returns `to_char` text, and a Node test runs the questions under `TZ=Asia/Karachi` to keep it fixed.
- **Fixed questions with limits.** A limit of 1 to 24 (default 10), one extra row fetched to say whether the answer was `truncated`, and at most 40 rows per side in `compare_designs`, so answers stay small enough for the model.

## Tenant isolation decision

The company comes only from the verified token (step 4's tenant module re-checks membership in D1 on every request) and is passed as `$1` to every query; no tool takes a company ID, and an `org_id` argument is ignored. Every key includes `org_id`, so even a join cannot reach another company's rows. Tests prove it: a new company sees nothing; two seeded companies diverge after one deletes an order (72 orders and 10,603.90 against 73 and 11,059.40); a colleague sees the company's data; a removed colleague gets 401. Row-level security comes in step 6.

## Evidence (6 December 2026)

### Live setup

- D1 `learn-mcp-step-05-auth`: the reviewed Better Auth SQL (the same as step 4) applied in the D1 Console: 16 tables, 22 indexes.
- Neon `step-05` (live): migrations 0001 to 0004 applied after the endpoint and timeline checks. The demo company has 73 orders, 147 lines and 11,059.40 in revenue (the same from the average-order question, the twelve monthly totals and the sum of every line).
- My test company was seeded with `seed:live` and verified: 73 orders, 147 lines, 11,059.40.

### Live tool calls

| Check | Claude | ChatGPT |
| --- | --- | --- |
| `describe_schema`: five tables, `org_id` in every key | ✅ | ✅ |
| `monthly_revenue`: December 2025 is 777.10; total 11,059.40 | ✅ | ✅ |
| `best_customers`: Sialkot Super Store, 1,986.10 from 9 orders | ✅ | ✅ |
| `compare_designs` (`revenue_by_city`): flat 10,559.35, normalized 11,059.40, gap 500.05 | ✅ | ✅ |

Screenshots: `claude.png` and `chatgpt.png` are each a labelled composite of two unedited screenshots, stacked without scaling. The originals are kept outside the repo.

### Build checks

- `npm run typecheck`: exit 0.
- `npm test`: 90 Vitest tests in the Workers runtime (4 files) and 9 Node tests (the migration runner, the timeline check and the dates under UTC+5), all passing on the `step-05-test` branch.
- `wrangler deploy --dry-run`: 684.91 KiB gzipped.
- Secret scan of every file to be committed: no real credential value; the only pattern match is the placeholder URL in `.dev.vars.example`.
- `.dev.vars`, `.env.test` and `.env.live` are git-ignored. Steps 00 to 04 have no changes.

## Scope and limitations

- **No row-level security yet.** Isolation in this step comes from the token, `$1` in every query and `org_id` in every key; step 6 adds RLS and Hyperdrive.
- **Read-only tools only.** Writes, pagination and transactions come in step 6.
- **Fixed questions.** The model chooses from ten questions; it cannot ask an arbitrary one. That keeps every query reviewed and safe.
- **A direct connection per request.** Each tool call takes a few hundred milliseconds to reach Neon in US East 2; Hyperdrive (step 6) pools connections.
- **Synthetic data only.** All companies, customers and orders are made up.

## Reflection

- **What I learned:** I learned how database normalization reduces duplication and improves the accuracy of business reports.
- **What was difficult and how I overcame it:** Managing separate database branches and maintaining tenant isolation was challenging, but branch identity checks, incremental migrations and automated tests helped me address these challenges.
- **What I will learn next:** I will independently study PostgreSQL row-level security and database access controls to strengthen multi-tenant application security.
