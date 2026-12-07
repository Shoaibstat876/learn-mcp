# Step 09 notes: generative UI with MCP Apps

**Live `/mcp` URL:** https://learn-mcp-step-09.shoaibstar876.workers.dev/mcp

**Deployed version:** `6b0200da-0e8a-468d-9df0-ffad20d1b560` (2026-12-08), compatibility date 2026-12-07.
**Live company:** "AUREX Demo Step 09's company" (shared tier, row-level security), seeded once with the demo sales (73 orders).

## What this step adds

Three React widgets, served as MCP Apps resources (`ui://stockroom/...`, MIME type `text/html;profile=mcp-app`) and linked from tools with `_meta.ui.resourceUri`. They use only the standard `@modelcontextprotocol/ext-apps` APIs, with no Claude- or ChatGPT-specific calls.

| Widget | Tool that shows it | What the user can do in it |
| --- | --- | --- |
| OrdersTable | `list_orders` | Read orders, then **Load more**, which calls `list_orders` again with the same filters and the cursor |
| SalesChart | `get_sales_summary` | Bar chart with a hidden table of the same numbers for screen readers. **By month / product / customer** re-asks the tool for the same period |
| OrderForm | `open_order_form` (new, read-only) | Pick a customer and products from the company's own lists, then **Record order**, which calls `create_order` |

- **Text fallback:** every one of these tools still returns a full text answer and structured content, so a client without MCP Apps works as before.
- **Self-contained pages:** each widget is one self-contained HTML file (about 466 KiB, about 131 KiB gzipped), built by `npm run build:widgets`. Each declares an empty CSP, so it loads nothing from outside and fetches nothing itself.
- **Safe rendering:** every result is shape-checked before it's shown, and anything unexpected becomes a readable message. Data is rendered as text by React, never as HTML.
- **Tenant isolation:** the pages are the same for every company. Private data reaches them only through tool results, which keep the step 07 tenant rules (the company comes from the token). `open_order_form` reads only the caller's company, and `create_order` re-checks everything on the server.

## Client evidence

| Client | What was checked | Result | File |
| --- | --- | --- | --- |
| Claude (claude.ai) | Orders table, Load more (10 → 20), chart regroup (product → month), order form → **UI-0901** (3 × Black Tea 1kg, 23.40) | Pass | `claude.png`, `screenshots/11-claude-connector-connected.png` |
| ChatGPT (Plugins, custom MCP server) | Connector and OAuth consent, orders table showing UI-0901 created in Claude, Load more (5 → 25), chart by month / product / customer, order form → **UI-0902** (2 × Black Tea 1kg, 15.60) | 7/7 pass | `chatgpt.png`, `screenshots/01-…` to `10-…` |

The two clients share one company and one database. An order recorded through the form in Claude appeared in ChatGPT's table, and the reverse also held.

## Live data check (2026-12-08, read-only transaction on the step-09 branch, timeline ...8420d1)

| Check | Result |
| --- | --- |
| Orders / units / revenue | 75 / 2,393 / 11,098.40, which matches the ChatGPT chart heading |
| UI-0901 (Claude) | 2026-12-07, Capital Corner Store, 3 units, 23.40 |
| UI-0902 (ChatGPT) | 2026-12-07, Capital Corner Store, 2 units, 15.60 |
| Duplicate order references in the company | 0 |
| UI-09xx orders in any other company | 0 |

Order dates are the server's UTC date, which is why the orders recorded late on 8 December PKT show 7 December.

## Tests (2026-12-08, against the step-09-test branch only)

- `npm test`: Vitest 12/12 files, **192/192**; `node --test` **28/28**; total **220/220**. `npm run typecheck` is clean.
- **New this step:**
  - `test/widgets.test.ts`: the resources, the `_meta.ui` links, the empty CSP, the text fallback, `open_order_form` isolation (no other company's customer, smuggled ids ignored, 401 without a token) and an order placed the way the form sends it.
  - `test-node/widgets.test.ts`: the result validators against hostile input, the bundles being self-contained and within budget, and a static scan showing no `innerHTML`, `eval` or `fetch` in the widgets.
- **Changed:** the tool list now has 16 tools. `open_order_form` is in the cross-tenant matrix. The resource probe now ignores the SDK's echo of the caller's own URI ("Resource not found: <uri>"), which was not a leak.

## Reflection

- **What I learned:** I saw interactive MCP tables, charts and forms working in both Claude and ChatGPT, backed by the same persistent server and database.
- **What was hard and how I got past it:** Setting up authentication in both clients and checking that orders persisted across them was the hardest part; I got past it by testing live, one step at a time.
- **What I will learn next on my own:** How to build secure, interactive MCP applications on my own.
