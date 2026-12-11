// Step 12: reading the CSV that bulk_import_orders receives. Pure functions only (no Worker,
// database or queue), so they are tested in Node.js too (test-node/csv-import.test.ts).
//
// The format, one order line per row, each row one complete order:
//   order_ref,order_date,customer,product,quantity
//   SO-9001,2026-11-02,Harbor Mart,Black Tea 1kg,3
//   ,2026-11-03,orders@summit.example,Matcha Powder 100g,1
// - order_ref   optional. Given: used as the order's reference, so importing the same file again
//               records nothing twice (the reference already exists). Empty: the server makes one
//               from the import ID and row number (IMP-<16 hex>-<row>), which a retried message
//               reuses, but a second import of the same file would record again. References that
//               start with "IMP-" are reserved for the server.
// - order_date  required, YYYY-MM-DD, from 2000-01-01 up to today (UTC).
// - customer    required, the customer's exact name (any case) or email, as in create_order.
// - product     required, the product's exact catalog name (any case).
// - quantity    required, a whole number from 1 to 10,000.
// Fields may be quoted ("Smith, Jones & Co"), with "" for a quote inside. Blank lines are skipped.
// Row numbers count data rows after the header, starting at 1.

export const CSV_HEADER = ["order_ref", "order_date", "customer", "product", "quantity"] as const;
/** The whole CSV travels inside the tool call, through the model's context, so it stays small. */
export const MAX_CSV_CHARS = 100_000;
export const MAX_IMPORT_ROWS = 1_000;
/** Rows per queue message (the step's brief): about 5-20 KB, so one 64 KB billing unit each. */
export const ROWS_PER_MESSAGE = 50;
export const MAX_QUANTITY = 10_000;
export const MAX_REASON = 300;

const ORDER_REF = /^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const QUANTITY = /^\d{1,5}$/;
// Tabs, line breaks and other control characters have no place in a name, and could hide text.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;

/** One data row that passed every check the server can make without the database. */
export interface ImportRow {
  row: number;
  /** Empty when the CSV left it blank; the consumer derives one. */
  order_ref: string;
  order_date: string;
  customer: string;
  product: string;
  quantity: number;
}

export interface RowProblem {
  row: number;
  reason: string;
}

export type ParsedCsv =
  | { ok: true; rows: ImportRow[]; problems: RowProblem[]; total: number }
  | { ok: false; error: string };

/** Splits CSV text into records of fields. Returns an error for an unterminated quote. */
export function splitCsv(text: string): { records: string[][] } | { error: string } {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else {
        field += c;
      }
      i += 1;
      continue;
    }
    if (c === '"' && field.length === 0) {
      quoted = true;
    } else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      if (c === "\r" && text[i + 1] === "\n") i += 1;
    } else {
      field += c;
    }
    i += 1;
  }
  if (quoted) return { error: "The CSV has a quote (\") that is never closed. Check the quoted values." };
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return { records };
}

const isBlank = (record: string[]) => record.every((value) => value.trim() === "");

/** Whether a YYYY-MM-DD date is real (no 2026-02-30). */
function isCalendarDate(text: string): boolean {
  if (!DATE.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

/** Why a date can't be used, or null. The same rule as create_order. */
export function dateProblem(date: string, today: string): string | null {
  if (!isCalendarDate(date)) return "order_date must be a real date written YYYY-MM-DD.";
  if (date > today) return "order_date is in the future. Use today or an earlier date.";
  if (date < "2000-01-01") return "order_date must be in 2000 or later.";
  return null;
}

function checkRow(row: number, values: string[], today: string): ImportRow | RowProblem {
  if (values.length !== CSV_HEADER.length) {
    return { row, reason: `Expected ${CSV_HEADER.length} values (${CSV_HEADER.join(", ")}), found ${values.length}.` };
  }
  const [orderRef, orderDate, customer, product, quantity] = values.map((value) => value.trim()) as [string, string, string, string, string];
  if (values.some((value) => CONTROL.test(value))) return { row, reason: "A value contains a control or invisible character." };
  if (orderRef !== "" && !ORDER_REF.test(orderRef)) return { row, reason: "order_ref must be 1-40 letters, digits or hyphens, starting with a letter or digit." };
  if (/^IMP-/i.test(orderRef)) return { row, reason: 'order_ref values starting with "IMP-" are reserved for references the server makes. Use another one, or leave it empty.' };
  const badDate = dateProblem(orderDate, today);
  if (badDate !== null) return { row, reason: badDate };
  if (customer === "" || customer.length > 120) return { row, reason: "customer must be 1-120 characters: the customer's exact name or email." };
  if (product === "" || product.length > 120) return { row, reason: "product must be 1-120 characters: the product's exact catalog name." };
  const amount = QUANTITY.test(quantity) ? Number(quantity) : Number.NaN;
  if (!Number.isInteger(amount) || amount < 1 || amount > MAX_QUANTITY) return { row, reason: `quantity must be a whole number from 1 to ${MAX_QUANTITY}.` };
  return { row, order_ref: orderRef, order_date: orderDate, customer, product, quantity: amount };
}

/**
 * Reads and checks a whole CSV. A problem with the file itself (size, header, quotes) is an error
 * and nothing is imported. A problem with one row makes that row a failed row with a reason; the
 * other rows still import.
 */
export function parseImportCsv(text: string, today: string): ParsedCsv {
  if (text.length > MAX_CSV_CHARS) {
    return { ok: false, error: `The CSV is ${text.length} characters; the limit is ${MAX_CSV_CHARS}. Split it into smaller imports.` };
  }
  const split = splitCsv(text.replace(/^\ufeff/, ""));
  if ("error" in split) return { ok: false, error: split.error };
  const records = split.records.filter((record) => !isBlank(record));
  const header = records.shift();
  const expected = CSV_HEADER.join(",");
  if (header === undefined || header.map((h) => h.trim().toLowerCase()).join(",") !== expected) {
    return { ok: false, error: `The first line must be exactly this header: ${expected}` };
  }
  if (records.length === 0) return { ok: false, error: "The CSV has a header but no rows to import." };
  if (records.length > MAX_IMPORT_ROWS) {
    return { ok: false, error: `The CSV has ${records.length} rows; the limit is ${MAX_IMPORT_ROWS} per import. Split it into smaller imports.` };
  }

  const rows: ImportRow[] = [];
  const problems: RowProblem[] = [];
  const firstRowOf = new Map<string, number>();
  records.forEach((values, index) => {
    const checked = checkRow(index + 1, values, today);
    if ("reason" in checked) {
      problems.push(checked);
      return;
    }
    // A reference given twice in one file: the first row keeps it, later rows fail.
    if (checked.order_ref !== "") {
      const first = firstRowOf.get(checked.order_ref);
      if (first !== undefined) {
        problems.push({ row: checked.row, reason: `order_ref ${checked.order_ref} is already used by row ${first} of this file.` });
        return;
      }
      firstRowOf.set(checked.order_ref, checked.row);
    }
    rows.push(checked);
  });
  return { ok: true, rows, problems, total: records.length };
}

/** The rows in queue-message-sized groups, in order. */
export function toBatches<T>(rows: readonly T[], size: number = ROWS_PER_MESSAGE): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < rows.length; i += size) batches.push(rows.slice(i, i + size));
  return batches;
}

// Queue byte limits (Cloudflare Queues): one message at most 128 KB, one sendBatch call at most
// 100 messages and 256 KB in all, each message counting about 100 bytes of metadata. Sizes are
// UTF-8 bytes, not characters: "語" is one character but three bytes, so a CSV of non-Latin names
// can be three times its character count.
export const MAX_MESSAGE_BYTES = 128_000;
export const MAX_SEND_BATCH_BYTES = 256_000;
export const MAX_SEND_BATCH_MESSAGES = 100;
const MESSAGE_OVERHEAD_BYTES = 100;
/** How full one sendBatch call may get: a safety margin below the 256 KB limit. */
export const SEND_BATCH_BUDGET_BYTES = 200_000;

/** The UTF-8 size of a value as JSON, as the queue counts it. */
export function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/**
 * Groups message bodies into sendBatch calls, in order, each within the byte budget and the
 * message count. Throws if a single body is too large for a message (the row limits make that
 * impossible: 50 rows of the longest values are under 64 KB even in three-byte characters).
 */
export function groupForSend<T>(bodies: readonly T[], budget: number = SEND_BATCH_BUDGET_BYTES): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  let used = 0;
  for (const body of bodies) {
    const size = jsonBytes(body) + MESSAGE_OVERHEAD_BYTES;
    if (size > MAX_MESSAGE_BYTES) throw new Error(`a queue message would be ${size} bytes, over the ${MAX_MESSAGE_BYTES}-byte limit`);
    if (current.length > 0 && (used + size > budget || current.length >= MAX_SEND_BATCH_MESSAGES)) {
      groups.push(current);
      current = [];
      used = 0;
    }
    current.push(body);
    used += size;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** A new import ID: IMP- and 16 upper-case hex characters (64 random bits). */
export function newImportId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `IMP-${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

/** The order reference a row records: its own, or one made from the import and row number. */
export function orderRefFor(importId: string, row: Pick<ImportRow, "row" | "order_ref">): string {
  return row.order_ref !== "" ? row.order_ref : `${importId}-${row.row}`;
}

/** Keeps a reason within the database's limit. */
export function clip(reason: string): string {
  return reason.length <= MAX_REASON ? reason : `${reason.slice(0, MAX_REASON - 3)}...`;
}
