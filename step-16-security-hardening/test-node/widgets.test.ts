// The widget side of step 09, the parts that need no host and no database: the run-time shape
// checks each widget applies to a tool result, the built pages (self-contained, within budget),
// and a static scan that no widget renders HTML from data. Run after npm run build:widgets.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseCreated, parseFormData, parsePage, parseReportProgress, parseSummary } from "../widgets/shared/parse.ts";

const ROOT = join(import.meta.dirname, "..");
// Step 14 adds the TaskStatus screen.
const WIDGETS = ["orders-table", "sales-chart", "order-form", "task-status"];
const XSS = '<img src=x onerror="alert(1)"><script>alert(2)</script>';

const order = { order_ref: "SO-1", order_date: "2026-11-01", customer: XSS, city: "Lahore", lines: 2, units: 5, order_value: "12.50" };
const page = { orders: [order], next_cursor: null, matching: { orders: 1, revenue: "12.50" } };
const summary = {
  group_by: "product",
  period: { from: "2026-01-01", to: "2026-11-30" },
  groups: [{ key: XSS, orders: 3, units: 9, revenue: "99.00" }],
  truncated: false,
  totals: { orders: 3, units: 9, revenue: "99.00" },
};
const form = { customers: [{ name: XSS, email: "a@b.test", city: "X" }], products: [{ name: "Tea", list_price: "4.20" }], today: "2026-12-08", truncated: false };
const created = { order_ref: "SO-2", order_date: "2026-12-08", customer: "A", order_value: "8.40", lines: [{ product: "Tea", quantity: 2, unit_price: "4.20", line_total: "8.40" }] };

test("valid results parse, and markup in names stays a plain string (React renders it as text)", () => {
  assert.equal(parsePage(page)?.orders[0]?.customer, XSS);
  assert.equal(parseSummary(summary)?.groups[0]?.key, XSS);
  assert.equal(parseFormData(form)?.customers[0]?.name, XSS);
  assert.deepEqual(parseCreated(created)?.lines[0], created.lines[0]);
  assert.equal(parsePage({ ...page, next_cursor: "abc" })?.next_cursor, "abc");
});

test("malformed or hostile results become null (shown as a readable problem), never half a screen", () => {
  const bad: [string, (v: unknown) => unknown, unknown][] = [
    ["nothing", parsePage, undefined],
    ["array", parsePage, [page]],
    ["money as number", parsePage, { ...page, matching: { orders: 1, revenue: 12.5 } }],
    ["NaN count", parsePage, { ...page, orders: [{ ...order, units: Number.NaN }] }],
    ["object as name", parsePage, { ...page, orders: [{ ...order, customer: { toString: "x" } }] }],
    ["unknown grouping", parseSummary, { ...summary, group_by: "org_id" }],
    ["revenue with script", parseSummary, { ...summary, groups: [{ ...summary.groups[0], revenue: "<b>1</b>" }] }],
    ["bad date", parseFormData, { ...form, today: "tomorrow" }],
    ["bad price", parseFormData, { ...form, products: [{ name: "Tea", list_price: "javascript:alert(1)" }] }],
    ["missing lines", parseCreated, { ...created, lines: undefined }],
  ];
  for (const [name, parse, value] of bad) assert.equal(parse(value), null, name);
});

test("step 14: TaskStatus reads the task's final result, get_report_status and the fallback start, and rejects anything else", () => {
  const id = `RPT-${"0A".repeat(16)}`;
  const month = { name: XSS, orders: 1, units: 2, revenue: "3.00" };
  const ready = {
    run_id: id, year: 2026, months: 18, status: "awaiting_approval", stage: "waiting for approval", finished: false, reason: null, next_step: "Ask an admin.",
    summary: { orders: 1, units: 2, revenue: "3.00", by_month: [month], top_products: [month], top_customers: [] },
  };
  assert.equal(parseReportProgress(ready)?.summary?.by_month[0]?.name, XSS);
  assert.equal(parseReportProgress({ run_id: id, year: 2026, months: 12, status: "started", reason: null })?.stage, "starting");
  assert.equal(parseReportProgress({ status: "confirmation_needed", year: 2026, months: 18 })?.run_id, null);
  assert.equal(parseReportProgress({ ...ready, status: "cancelled", finished: true, summary: null, reason: "Cancelled." })?.finished, true);
  const bad: unknown[] = [
    undefined, [ready], { ...ready, status: "hacked" }, { ...ready, run_id: "RPT-../x" }, { ...ready, months: 99 },
    { ...ready, summary: { ...ready.summary, revenue: 3 } }, { ...ready, reason: 42 }, { status: "started", year: 2026 },
    { ...ready, summary: { ...ready.summary, by_month: new Array(25).fill(month) } },
  ];
  for (const v of bad) assert.equal(parseReportProgress(v), null, JSON.stringify(v)?.slice(0, 80));
});

test("each built page is one self-contained file within the size budget", () => {
  const generated = readFileSync(join(ROOT, "src", "widgets", "bundles.generated.ts"), "utf8");
  for (const name of WIDGETS) {
    const html = readFileSync(join(ROOT, "widgets", "dist", name, "index.html"), "utf8");
    assert.match(html, /^<!doctype html>/i, name);
    assert.doesNotMatch(html, /<script[^>]+\bsrc=|<link[^>]+\bhref=|\bimport\s*\(\s*["']https?:/i, name);
    assert.ok(html.length < 600_000, `${name} is ${html.length} bytes`);
    assert.ok(generated.includes(JSON.stringify(name)), `${name} is in bundles.generated.ts`);
  }
});

test("no widget source renders HTML from data, uses eval, or fetches on its own", () => {
  const files: string[] = [];
  for (const dir of [...WIDGETS, "shared"]) {
    for (const f of readdirSync(join(ROOT, "widgets", dir))) if (/\.tsx?$/.test(f)) files.push(join(ROOT, "widgets", dir, f));
  }
  assert.ok(files.length >= 5);
  for (const file of files) {
    // Strip comments: the security notes mention the very APIs they forbid.
    const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.doesNotMatch(code, /dangerouslySetInnerHTML|\.innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(|\bfetch\(|XMLHttpRequest|WebSocket|localStorage|sessionStorage/, file);
  }
});
