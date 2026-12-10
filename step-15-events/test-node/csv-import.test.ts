// Step 12: the CSV checks behind bulk_import_orders, in Node.js (no database, no Worker), so they
// also run in CI. What the consumer does with the rows is tested in test/imports/.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CSV_HEADER,
  MAX_CSV_CHARS,
  MAX_IMPORT_ROWS,
  MAX_SEND_BATCH_MESSAGES,
  ROWS_PER_MESSAGE,
  SEND_BATCH_BUDGET_BYTES,
  clip,
  groupForSend,
  jsonBytes,
  newImportId,
  orderRefFor,
  parseImportCsv,
  splitCsv,
  toBatches,
} from "../src/imports/csv.ts";

const TODAY = "2026-12-08";
const HEADER = CSV_HEADER.join(",");
const csv = (...lines: string[]) => [HEADER, ...lines].join("\n");

test("reads good rows, with optional order_ref, any header case and Windows line endings", () => {
  const parsed = parseImportCsv("Order_Ref,ORDER_DATE,customer,product,quantity\r\nSO-1,2026-11-01,Harbor Mart,Black Tea 1kg,3\r\n,2026-11-02,orders@summit.example,Matcha Powder 100g,1\r\n", TODAY);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.total, 2);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.rows, [
    { row: 1, order_ref: "SO-1", order_date: "2026-11-01", customer: "Harbor Mart", product: "Black Tea 1kg", quantity: 3 },
    { row: 2, order_ref: "", order_date: "2026-11-02", customer: "orders@summit.example", product: "Matcha Powder 100g", quantity: 1 },
  ]);
});

test("quoted values may hold commas and quotes; blank lines are skipped", () => {
  const parsed = parseImportCsv(csv('SO-2,2026-11-01,"Smith, Jones & ""Co""",Black Tea 1kg,2', "", "  ,  ,  ,  ,  "), TODAY);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.total, 1);
  assert.equal(parsed.rows[0]?.customer, 'Smith, Jones & "Co"');
});

test("a bad file is refused whole, with a reason: header, size, row count, quotes, no rows", () => {
  const cases: [string, RegExp][] = [
    ["order_ref,date,customer,product,quantity\nSO-1,2026-11-01,A,B,1", /exactly this header/],
    ["", /exactly this header/],
    [HEADER, /no rows/],
    [csv('SO-1,2026-11-01,"Harbor Mart,Black Tea 1kg,1'), /never closed/],
    [csv(...Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `R-${i},2026-11-01,A,B,1`)), /limit is 1000/],
    ["x".repeat(MAX_CSV_CHARS + 1), /limit is 100000/],
  ];
  for (const [text, reason] of cases) {
    const parsed = parseImportCsv(text, TODAY);
    assert.equal(parsed.ok, false, `expected a refusal for ${text.slice(0, 40)}`);
    if (!parsed.ok) assert.match(parsed.error, reason);
  }
});

test("a bad row fails alone, with a reason the user can act on; the other rows still import", () => {
  const parsed = parseImportCsv(
    csv(
      "OK-1,2026-11-01,Harbor Mart,Black Tea 1kg,1",
      "OK-2,2026-12-09,Harbor Mart,Black Tea 1kg,1", // future
      "OK-3,2026-02-30,Harbor Mart,Black Tea 1kg,1", // not a real date
      "OK-4,1999-12-31,Harbor Mart,Black Tea 1kg,1", // before 2000
      "OK-5,2026-11-01,Harbor Mart,Black Tea 1kg,0", // quantity 0
      "OK-6,2026-11-01,Harbor Mart,Black Tea 1kg,1.5",
      "OK-7,2026-11-01,Harbor Mart,Black Tea 1kg,10001",
      "OK-8,2026-11-01,,Black Tea 1kg,1", // no customer
      "OK-9,2026-11-01,Harbor Mart,,1", // no product
      "bad ref!,2026-11-01,Harbor Mart,Black Tea 1kg,1",
      "IMP-0000000000000001-1,2026-11-01,Harbor Mart,Black Tea 1kg,1", // reserved
      "OK-1,2026-11-01,Harbor Mart,Black Tea 1kg,2", // repeats row 1's reference
      "OK-13,2026-11-01,Harbor Mart,Black Tea 1kg", // missing a value
      "OK-14,2026-11-01,Harbor\u200bMart,Black Tea 1kg,1", // invisible character
      ",2026-11-01,Harbor Mart,Black Tea 1kg,10000",
    ),
    TODAY,
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.total, 15);
  assert.deepEqual(parsed.rows.map((r) => r.row), [1, 15]);
  assert.deepEqual(parsed.problems.map((p) => p.row), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  const reason = (row: number) => parsed.problems.find((p) => p.row === row)?.reason ?? "";
  assert.match(reason(2), /future/);
  assert.match(reason(3), /real date/);
  assert.match(reason(4), /2000 or later/);
  assert.match(reason(5), /whole number from 1 to 10000/);
  assert.match(reason(11), /reserved/);
  assert.match(reason(12), /already used by row 1/);
  assert.match(reason(13), /Expected 5 values/);
  assert.match(reason(14), /invisible/);
});

test("rows go to the queue in messages of at most 50, in order", () => {
  const rows = Array.from({ length: 121 }, (_, i) => i + 1);
  const batches = toBatches(rows);
  assert.equal(ROWS_PER_MESSAGE, 50);
  assert.deepEqual(batches.map((b) => b.length), [50, 50, 21]);
  assert.deepEqual(batches.flat(), rows);
  assert.deepEqual(toBatches([]), []);
});

/** The largest message the checks allow, with names in a given character. */
function largestMessage(char: string) {
  const long = char.repeat(120 / char.length);
  assert.equal(long.length, 120); // the CSV check counts UTF-16 units, like String.length
  const row = { row: 1000, order_ref: "R".repeat(40), order_date: TODAY, customer: long, product: long, quantity: 10_000 };
  return { v: 1, envelope: { orgId: "o".repeat(64), userId: "u".repeat(64), requestId: "r".repeat(64) }, importId: newImportId(), rows: Array(50).fill(row) };
}

test("a message of 50 of the longest valid rows stays under one 64 KB billing unit, counted in UTF-8 bytes", () => {
  // Latin (1 byte), Arabic/Urdu (2 bytes), Chinese (3 bytes) and emoji (4 bytes per 2 UTF-16 units).
  for (const char of ["x", "\u0627", "\u8a9e", "\u{1F600}"]) {
    const bytes = jsonBytes(largestMessage(char));
    assert.ok(bytes < 64_000, `a message of ${JSON.stringify(char)} names is ${bytes} bytes`);
  }
  // Characters are not bytes: the same 120-character names take about three times the space.
  assert.ok(jsonBytes(largestMessage("\u8a9e")) > 2 * jsonBytes(largestMessage("x")));
});

test("messages are sent in groups within the 256 KB per-call limit, even when every name is three-byte text", () => {
  const wide = Array.from({ length: 20 }, () => largestMessage("\u8a9e")); // 1,000 rows of the widest names
  const groups = groupForSend(wide);
  assert.ok(groups.length > 1, "20 wide messages must not go in one call");
  assert.deepEqual(groups.flat(), wide); // nothing lost or reordered
  for (const group of groups) {
    const bytes = group.reduce((sum, body) => sum + jsonBytes(body) + 100, 0);
    assert.ok(bytes <= SEND_BATCH_BUDGET_BYTES, `a call of ${bytes} bytes`);
    assert.ok(group.length <= MAX_SEND_BATCH_MESSAGES);
  }
  // Ordinary imports still go in one call.
  assert.equal(groupForSend(Array.from({ length: 20 }, () => ({ small: true }))).length, 1);
});

test("a single message over the 128 KB queue limit is refused before anything is sent", () => {
  assert.throws(() => groupForSend([{ huge: "x".repeat(130_000) }]), /over the 128000-byte limit/);
});

test("import IDs are IMP- plus 16 hex characters, and differ every time", () => {
  const ids = new Set(Array.from({ length: 1000 }, newImportId));
  assert.equal(ids.size, 1000);
  for (const id of ids) assert.match(id, /^IMP-[0-9A-F]{16}$/);
});

test("the order reference: the row's own, or one made from the import and row number (stable across retries)", () => {
  assert.equal(orderRefFor("IMP-00000000000000AB", { row: 7, order_ref: "SO-7" }), "SO-7");
  assert.equal(orderRefFor("IMP-00000000000000AB", { row: 7, order_ref: "" }), "IMP-00000000000000AB-7");
  assert.equal(orderRefFor("IMP-00000000000000AB", { row: 7, order_ref: "" }), orderRefFor("IMP-00000000000000AB", { row: 7, order_ref: "" }));
  // The longest made reference fits create_order's 40-character rule.
  assert.match(orderRefFor("IMP-FFFFFFFFFFFFFFFF", { row: 1000, order_ref: "" }), /^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/);
});

test("splitCsv keeps empty fields and a last line without a line break", () => {
  assert.deepEqual(splitCsv("a,,c\nd,e,"), { records: [["a", "", "c"], ["d", "e", ""]] });
});

test("reasons are kept within the database's 300-character limit", () => {
  assert.equal(clip("short"), "short");
  assert.equal(clip("y".repeat(500)).length, 300);
});
