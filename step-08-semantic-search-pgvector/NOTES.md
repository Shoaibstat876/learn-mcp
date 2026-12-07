# Step 08 notes: search by meaning with pgvector

**Live `/mcp` URL:** https://learn-mcp-step-08.shoaibstar876.workers.dev/mcp

**Live companies:** Harbor Mart's company is on the shared tier, and Summit Wholesale's company is on the dedicated tier (`stockroom_enterprise`). Each has 73 seeded orders, 15 policy passages and 11 product embeddings, all made with bge-m3.
**Names:** "Harbor Mart's company" and "Summit Wholesale's company" are the signed-in companies (Better Auth organizations). "Harbor Wholesale" and "Summit Retail" are only the titles of their seeded policy documents (`policies/harbor/`, `policies/summit/`), so cited answers and the ChatGPT screenshot show those titles. Verified 2026-12-07: `list_my_companies` returns "Harbor Mart's company" (shared tier), and `search_sales_policy` cites "Harbor Wholesale discount policy" in that company.
Live isolation check on 2026-12-07, read-only, as `app_connector`: 13/13 passed. Each company's rows are only in its own database. With no `org_id` filter, row-level security alone shows each company only its own 15 passages, and no company set shows none. The same question returns Harbor's "at most 10% off" (discounts, 5) and Summit's no-discount rule (discounts, 5).

**Defence video:** https://www.youtube.com/watch?v=D5wSuB46a9o

## Client evidence (2026-12-07)

| Client | Company (tier) | Cited answer | Abstention | File |
| --- | --- | --- | --- | --- |
| Claude | Harbor Mart's company (shared) | "15% off a new customer's first order?" → no, at most 10%, citing (discounts, 5) at 0.764, plus (discounts, 3) and (credit-terms, 4) | Parking question: not covered (best 0.417, below 0.55) | `claude.png` |
| ChatGPT | Summit Wholesale's company (dedicated) | Same question → no first-order discount, free delivery instead, citing (discounts, 5) at 0.669 | Parking question: not covered, no citation | `chatgpt.png` |

The same question gets each company's own rule, through two clients and two tiers. Both similarity scores match the server's own read-only check, as `app_connector`, to three decimals.

## Retrieval eval (evals/retrieval.json, 12 questions)

Measured on 2026-12-07 with bge-m3 (`@cf/baai/bge-m3`, 1,024 dimensions) through `npm run eval:retrieval`.

| Embedder | Policy threshold | Found in top three | Correct abstentions |
| --- | --- | --- | --- |
| bge-m3 (the Worker) | 0.55 | 10/10 | 2/2 |
| test (CI, no network) | 0.25 | 6/10 | 2/2 |

Threshold sweep for bge-m3 (found / abstentions): 0.45 → 10/10, 1/2 · 0.50 → 10/10, 1/2 · **0.55 → 10/10, 2/2** · 0.60 → 9/10, 2/2 · 0.65 → 7/10, 2/2.
0.55 is the only value that gets both right. The weakest right answer scored 0.588 and the strongest off-topic question scored 0.532, so the margin is small. Re-run the eval whenever the policies change.

Both baselines are in `evals/baseline.json`. CI (`.github/workflows/step-08-retrieval.yml`) fails if either number drops for the test embedder.

## Products: search by words versus search by meaning

Seven questions against one company's 11 product descriptions (bge-m3):

| Question | Wanted | By meaning | By words (`to_tsvector('simple', name)`) |
| --- | --- | --- | --- |
| "3kg" (code) | Laundry Powder 3kg | miss (Roasted Peanuts 1kg, 0.524) | hit |
| "500ml" (code) | Hand Wash 500ml | 2nd place, 0.550 | hit |
| "100g" (code) | Matcha Powder 100g | miss (Toothpaste 150g, 0.552) | hit |
| "a hot drink with not much caffeine" | Green Tea 500g | hit, 0.805 | none |
| "something to clean greasy pans" | Dish Soap 1L | hit, 0.621 | none |
| "a snack to serve with cheese" | Salted Crackers 24-pack | hit, 0.661 | none |
| "frozen fish for the freezer" | abstain | 0.532 (kept at 0.5) | none |

Search by words finds codes, and search by meaning finds needs. Neither one does both.
The product threshold moved from 0.5 to **0.6**. That keeps all three right answers and abstains on the off-topic question and on the bare codes.
**Decision: `find_products` now searches by words too.** Words in the request that contain a digit ("3kg", "500ml", "24-pack") are matched against product names with `to_tsvector('simple', name) @@ plainto_tsquery('simple', $2)`. That runs in the same tenant transaction as the search by meaning, with `org_id = $1`, and the terms are bound as a parameter.
Name matches come first, then matches by meaning that aren't already listed. Each product says how it matched (`match`: words or meaning). A request with no code terms works exactly as before.
Re-measured with bge-m3 through the tool's merge logic: 9/9 right. The three bare codes and "Do you have the 100g matcha in stock?" are found by words. The three needs in plain words are found by meaning. "frozen fish for the freezer" and "2kg" abstain.
Policy search is unchanged: the question set still scores 10/10 found and 2/2 abstentions.
Tests (`test/search/policy-search.test.ts`) cover exact sizes, a size inside a sentence, a need in plain words, abstaining on a size no product has, and isolation. In that test, each company in each tier finds only its own 330ml product.

## EXPLAIN and the HNSW index (step-08-test, one transaction, rolled back)

| Case | Plan | Time |
| --- | --- | --- |
| Today (16 passages, largest test company) | primary-key index on `org_id`, then top-N sort | 0.26 ms |
| 5,000 passages in one company, no vector index | sequential scan, hash join, top-N sort | 28.0 ms |
| 5,000 passages, HNSW (`vector_cosine_ops`) | HNSW index scan | 1.35 ms |
| Same HNSW, small company (16 passages) | planner still picks the primary-key index | 0.20 ms |

- The HNSW index took 5.3 s to build and is 8.0 KB per passage, which is more than the table itself.
- HNSW is approximate. On 20 random questions, recall@10 against the exact search was 39%. Random vectors are the worst case for HNSW, so real text should do better, but it is never exact.
- When HNSW starts to matter: when one company has thousands of passages and the exact search takes tens of milliseconds. At today's size, the tenant filter and the primary key already make the search fast, so this step adds no index migration.
- Tenancy caveat: HNSW filters by `org_id` after it finds near neighbours. If a small company shares a large table, the index can return fewer than three rows. Before adding the index, set `hnsw.iterative_scan` (pgvector 0.8; the test branch runs 0.8.7) and test it.

## Cost per 1,000 passages

- **Storage (measured):** 5.6 KB per passage for the table and its key, plus 8.0 KB if HNSW is added. That is about 5.6 MB per 1,000 passages, or 13.6 MB with HNSW. At Neon's $0.35 per GB-month, that's about $0.002 a month, or $0.005 with HNSW.
- **Embedding:** bge-m3 costs $0.012 per million input tokens (1,075 Neurons). A rule of about 50 tokens means 1,000 passages ≈ 50,000 tokens ≈ 54 Neurons ≈ $0.0006.
- **Free allowance:** the Workers AI free allowance is 10,000 Neurons a day, about 9.3 million tokens. That covers embedding about 186,000 passages a day, or about 600,000 questions of about 15 tokens each.
- **This session:** all the measuring (two eval runs and two experiment runs) used fewer than 2,000 tokens, about 2 Neurons. Nothing was spent.

## Test results (2026-12-07)

`npm test` on Node 24.23.0 (portable runtime, first on PATH for that command only), against the step-08-test branch (endpoint ...vistyo, timeline ...fec475, both tenant databases). The live step-08 branch was not touched.

| Runner | Result |
| --- | --- |
| Vitest (Workers runtime) | 11 files, 182 passed |
| Node runner (`test-node/`) | 24 passed, 0 failed, 0 skipped |

Exit code 0, about 6 minutes. The only warnings were Wrangler's notes that the AI binding reaches Workers AI remotely.

## Reflection

- What I learned: I learned how semantic search works using pgvector and how to protect company-specific data.
- What was hard and how I got past it: Searching exact product sizes was difficult, so I improved the results by combining semantic search with word search.
- What I will learn next on my own: Next, I want to learn how to improve semantic search accuracy and database performance.
