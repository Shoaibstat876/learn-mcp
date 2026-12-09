// Run-time shape checks for what each widget receives. A tool result is untrusted input to the
// widget: anything that does not match becomes null, which the widget shows as a readable
// problem instead of crashing or rendering half a screen. Plain TypeScript with no DOM or React,
// so Node's test runner can check it directly (test-node/widgets.test.ts).

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const isString = (v: unknown): v is string => typeof v === "string";
export const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const isMoney = (v: unknown): v is string => typeof v === "string" && /^-?\d+\.\d{2}$/.test(v);
const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

/** Same rules as create_order's input schema. */
export const ORDER_REF = /^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/;
export const MAX_LINES = 25;

// ---- list_orders -> OrdersTable
export interface Order { order_ref: string; order_date: string; customer: string; city: string; lines: number; units: number; order_value: string }
export interface Page { orders: Order[]; next_cursor: string | null; matching: { orders: number; revenue: string } }

function parseOrder(v: unknown): Order | null {
  if (!isObject(v)) return null;
  const { order_ref, order_date, customer, city, lines, units, order_value } = v;
  if (!isString(order_ref) || !isString(order_date) || !isString(customer) || !isString(city) || !isNumber(lines) || !isNumber(units) || !isMoney(order_value)) return null;
  return { order_ref, order_date, customer, city, lines, units, order_value };
}

export function parsePage(v: unknown): Page | null {
  if (!isObject(v) || !Array.isArray(v.orders) || !isObject(v.matching)) return null;
  const orders = v.orders.map(parseOrder);
  if (orders.some((o) => o === null)) return null;
  const { orders: count, revenue } = v.matching;
  if (!isNumber(count) || !isMoney(revenue)) return null;
  const next = v.next_cursor;
  if (next !== null && !isString(next)) return null;
  return { orders: orders as Order[], next_cursor: next, matching: { orders: count, revenue } };
}

// ---- get_sales_summary -> SalesChart
export const GROUPS = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUPS)[number];
export interface Group { key: string; orders: number; units: number; revenue: string }
export interface Summary { group_by: GroupBy; period: { from: string; to: string }; groups: Group[]; truncated: boolean; totals: { orders: number; units: number; revenue: string } }

export function parseSummary(v: unknown): Summary | null {
  if (!isObject(v) || !isObject(v.period) || !isObject(v.totals) || !Array.isArray(v.groups)) return null;
  const group_by = v.group_by;
  if (!GROUPS.includes(group_by as GroupBy)) return null;
  const groups: Group[] = [];
  for (const g of v.groups) {
    if (!isObject(g) || !isString(g.key) || !isNumber(g.orders) || !isNumber(g.units) || !isMoney(g.revenue)) return null;
    groups.push({ key: g.key, orders: g.orders, units: g.units, revenue: g.revenue });
  }
  const { from, to } = v.period;
  const { orders, units, revenue } = v.totals;
  if (!isString(from) || !isString(to) || !isNumber(orders) || !isNumber(units) || !isMoney(revenue) || typeof v.truncated !== "boolean") return null;
  return { group_by: group_by as GroupBy, period: { from, to }, groups, truncated: v.truncated, totals: { orders, units, revenue } };
}

// ---- open_order_form -> OrderForm
export interface FormData {
  customers: { name: string; email: string; city: string }[];
  products: { name: string; list_price: string }[];
  today: string;
  truncated: boolean;
}

export function parseFormData(v: unknown): FormData | null {
  if (!isObject(v) || !Array.isArray(v.customers) || !Array.isArray(v.products) || !isDate(v.today) || typeof v.truncated !== "boolean") return null;
  const customers: FormData["customers"] = [];
  for (const c of v.customers) {
    if (!isObject(c) || !isString(c.name) || !isString(c.email) || !isString(c.city)) return null;
    customers.push({ name: c.name, email: c.email, city: c.city });
  }
  const products: FormData["products"] = [];
  for (const p of v.products) {
    if (!isObject(p) || !isString(p.name) || !isMoney(p.list_price)) return null;
    products.push({ name: p.name, list_price: p.list_price });
  }
  return { customers, products, today: v.today, truncated: v.truncated };
}

// ---- create_order (called from OrderForm)
export interface Created { order_ref: string; order_date: string; customer: string; order_value: string; lines: { product: string; quantity: number; unit_price: string; line_total: string }[] }

export function parseCreated(v: unknown): Created | null {
  if (!isObject(v) || !isString(v.order_ref) || !isDate(v.order_date) || !isString(v.customer) || !isMoney(v.order_value) || !Array.isArray(v.lines)) return null;
  const lines: Created["lines"] = [];
  for (const l of v.lines) {
    if (!isObject(l) || !isString(l.product) || !isNumber(l.quantity) || !isMoney(l.unit_price) || !isMoney(l.line_total)) return null;
    lines.push({ product: l.product, quantity: l.quantity, unit_price: l.unit_price, line_total: l.line_total });
  }
  return { order_ref: v.order_ref, order_date: v.order_date, customer: v.customer, order_value: v.order_value, lines };
}
