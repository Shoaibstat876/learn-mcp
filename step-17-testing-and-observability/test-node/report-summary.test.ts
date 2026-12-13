// Step 13: the pure part of the report Workflow (adding up the pages), in Node.js with no database,
// so CI runs it on every change. The same pages must always give the same report, and splitting the
// orders into more pages must never change the totals.

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSummary, centsToMoney, TOP_N, type PageLine } from "../src/reports/summary.ts";

const line = (kind: PageLine["kind"], id: string, name: string, orders: number, units: number, cents: number): PageLine => ({ kind, id, name, orders, units, cents });

test("money is exact in cents", () => {
  assert.equal(centsToMoney(0), "0.00");
  assert.equal(centsToMoney(5), "0.05");
  assert.equal(centsToMoney(123456), "1234.56");
  // 0.1 + 0.2 in floating point is 0.30000000000000004; in cents it is exact.
  const pages = [[line("total", "", "", 1, 1, 10)], [line("total", "", "", 1, 1, 20)]];
  assert.equal(buildSummary(2026, pages).revenue, "0.30");
});

test("one page or many pages give the same report", () => {
  const onePage = [
    [
      line("month", "2026-01", "2026-01", 2, 3, 3000),
      line("month", "2026-03", "2026-03", 1, 1, 500),
      line("product", "1", "Black Tea 1kg", 2, 3, 3000),
      line("product", "2", "Matcha Powder 100g", 1, 1, 500),
      line("customer", "7", "Harbor Mart (Lahore)", 3, 4, 3500),
      line("total", "", "", 3, 4, 3500),
    ],
  ];
  const twoPages = [
    [line("month", "2026-01", "2026-01", 2, 3, 3000), line("product", "1", "Black Tea 1kg", 2, 3, 3000), line("customer", "7", "Harbor Mart (Lahore)", 2, 3, 3000), line("total", "", "", 2, 3, 3000)],
    [line("month", "2026-03", "2026-03", 1, 1, 500), line("product", "2", "Matcha Powder 100g", 1, 1, 500), line("customer", "7", "Harbor Mart (Lahore)", 1, 1, 500), line("total", "", "", 1, 1, 500)],
  ];
  const a = buildSummary(2026, onePage);
  const b = buildSummary(2026, twoPages);
  assert.deepEqual({ ...a, pages_read: 0 }, { ...b, pages_read: 0 });
  assert.equal(a.orders, 3);
  assert.equal(a.revenue, "35.00");
  assert.equal(a.top_customers[0]?.orders, 3);
});

test("all twelve months are listed, including months with no sales", () => {
  const summary = buildSummary(2026, [[line("month", "2026-05", "2026-05", 1, 1, 100), line("total", "", "", 1, 1, 100)]]);
  assert.deepEqual(summary.by_month.map((m) => m.name), ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]);
  assert.equal(summary.by_month[4]?.revenue, "1.00");
  assert.equal(summary.by_month[0]?.revenue, "0.00");
});

test("an empty year gives a report of zeros, not an error", () => {
  const summary = buildSummary(2026, [[]]);
  assert.equal(summary.orders, 0);
  assert.equal(summary.revenue, "0.00");
  assert.deepEqual(summary.top_products, []);
});

test("top lists are capped, ordered by revenue, ties by name; two customers with one name stay apart", () => {
  const products = Array.from({ length: TOP_N + 5 }, (_, i) => line("product", String(i), `P${String(i).padStart(2, "0")}`, 1, 1, i === 3 ? 999 : 100));
  const summary = buildSummary(2026, [[...products, line("customer", "1", "Ali (Karachi)", 1, 1, 100), line("customer", "2", "Ali (Karachi)", 1, 1, 200)]]);
  assert.equal(summary.top_products.length, TOP_N);
  assert.equal(summary.products_sold, TOP_N + 5);
  assert.equal(summary.top_products[0]?.name, "P03");
  assert.equal(summary.top_products[1]?.name, "P00");
  assert.equal(summary.customers_buying, 2);
  assert.deepEqual(summary.top_customers.map((c) => c.revenue), ["2.00", "1.00"]);
});
