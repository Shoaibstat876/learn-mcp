import * as z from "zod";

// Step 13: turning the per-page totals the Workflow saves into the finished year report.
// Pure functions with no Worker imports, so test-node/report-summary.test.ts runs them in Node (CI).
//
// Money is counted in whole cents (integers) and only turned into "123.45" at the end, so adding
// up many pages never picks up floating-point error.

/** One line of a page's totals, as REPORT_PAGE_TOTALS_SQL returns it (cents as text). */
export const PageLineSchema = z.object({
  kind: z.enum(["month", "product", "customer", "total"]),
  id: z.string().max(64),
  name: z.string().max(300),
  orders: z.number().int().nonnegative(),
  units: z.number().int().nonnegative(),
  cents: z.number().int().nonnegative(),
});
export type PageLine = z.infer<typeof PageLineSchema>;

/** Rows of a group in the finished report. */
export const ReportRowSchema = z.object({
  name: z.string(),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.string().describe("Revenue in the company's currency, two decimals"),
});
export type ReportRow = z.infer<typeof ReportRowSchema>;

/** How many products and customers the report lists by name (the rest are only counted). */
export const TOP_N = 10;

export const ReportSummarySchema = z.object({
  year: z.number().int(),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.string(),
  by_month: z.array(ReportRowSchema).describe("Every month the report covers, YYYY-MM, including months with no sales"),
  top_products: z.array(ReportRowSchema).describe(`The ${TOP_N} products with the most revenue`),
  top_customers: z.array(ReportRowSchema).describe(`The ${TOP_N} customers with the most revenue`),
  products_sold: z.number().int(),
  customers_buying: z.number().int(),
  pages_read: z.number().int(),
  // Step 14: a report covers `months` months ending with December of `year` (12 = the calendar year).
  months: z.number().int().min(1).max(24).optional(),
  first_month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("The first month the report covers, YYYY-MM"),
});
export type ReportSummary = z.infer<typeof ReportSummarySchema>;

/**
 * Step 14: the months a report covers: `months` months ending with December of `year`, as YYYY-MM,
 * plus the date range for the orders query (from inclusive, to exclusive).
 */
export function periodOf(year: number, months: number): { from: string; to: string; monthKeys: string[] } {
  const monthKeys: string[] = [];
  const last = year * 12 + 11; // December of `year`, counted in months since year 0
  for (let i = last - months + 1; i <= last; i += 1) {
    monthKeys.push(`${Math.floor(i / 12)}-${((i % 12) + 1).toString().padStart(2, "0")}`);
  }
  return { from: `${monthKeys[0] as string}-01`, to: `${year + 1}-01-01`, monthKeys };
}

/** 12345 cents -> "123.45". */
export function centsToMoney(cents: number): string {
  const whole = Math.floor(cents / 100);
  const rest = cents % 100;
  return `${whole}.${rest.toString().padStart(2, "0")}`;
}

type Totals = { name: string; orders: number; units: number; cents: number };

function add(map: Map<string, Totals>, key: string, line: PageLine): void {
  const found = map.get(key);
  if (found === undefined) map.set(key, { name: line.name, orders: line.orders, units: line.units, cents: line.cents });
  else {
    found.orders += line.orders;
    found.units += line.units;
    found.cents += line.cents;
  }
}

const toRow = (t: Totals): ReportRow => ({ name: t.name, orders: t.orders, units: t.units, revenue: centsToMoney(t.cents) });

/** Most revenue first; ties by name, so the same data always gives the same report. */
function top(map: Map<string, Totals>): ReportRow[] {
  return [...map.values()]
    .sort((a, b) => b.cents - a.cents || a.name.localeCompare(b.name))
    .slice(0, TOP_N)
    .map(toRow);
}

/**
 * Adds up every page's totals. Each order is in exactly one page, so the order counts per group
 * add up too (an order's lines never straddle two pages). Products and customers are keyed by id,
 * so two customers with the same name are never merged.
 */
export function buildSummary(year: number, pages: readonly (readonly PageLine[])[], monthCount = 12): ReportSummary {
  const months = new Map<string, Totals>();
  const products = new Map<string, Totals>();
  const customers = new Map<string, Totals>();
  const total: Totals = { name: "total", orders: 0, units: 0, cents: 0 };
  for (const page of pages) {
    for (const line of page) {
      if (line.kind === "month") add(months, line.id, line);
      else if (line.kind === "product") add(products, line.id, line);
      else if (line.kind === "customer") add(customers, line.id, line);
      else {
        total.orders += line.orders;
        total.units += line.units;
        total.cents += line.cents;
      }
    }
  }
  const period = periodOf(year, monthCount);
  const byMonth: ReportRow[] = period.monthKeys.map((key) => toRow(months.get(key) ?? { name: key, orders: 0, units: 0, cents: 0 }));
  return {
    year,
    orders: total.orders,
    units: total.units,
    revenue: centsToMoney(total.cents),
    by_month: byMonth,
    top_products: top(products),
    top_customers: top(customers),
    products_sold: products.size,
    customers_buying: customers.size,
    pages_read: pages.length,
    months: monthCount,
    first_month: period.monthKeys[0] as string,
  };
}


/** The report in a few sentences, for a tool result's text (step 13's get_report_status, step 14's task result). */
export function summaryLines(summary: ReportSummary): string[] {
  const busiest = [...summary.by_month].sort((a, b) => Number(b.revenue) - Number(a.revenue))[0];
  const period = summary.months === undefined || summary.months === 12 ? `${summary.year}` : `${summary.first_month ?? "?"} to ${summary.year}-12 (${summary.months} months)`;
  return [
    `${period}: ${summary.orders} orders, ${summary.units} units, revenue ${summary.revenue}; ${summary.products_sold} products sold to ${summary.customers_buying} customers.`,
    busiest !== undefined && summary.orders > 0 ? `Best month: ${busiest.name} (${busiest.revenue}).` : "",
    summary.top_products[0] ? `Top product: ${summary.top_products[0].name} (${summary.top_products[0].revenue}).` : "",
    summary.top_customers[0] ? `Top customer: ${summary.top_customers[0].name} (${summary.top_customers[0].revenue}).` : "",
  ].filter((l) => l !== "");
}