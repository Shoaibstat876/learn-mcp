// The SQL behind list_orders, get_sales_summary and create_order. As in questions.ts, each is
// fixed text written here; the model only fills typed, bound parameters. Every statement still
// filters on org_id = $1 even though row-level security filters too: two guards, and the query
// check in test/query-check.test.ts proves the first one is never missing.
// Internal ids (order_id, customer_id, product_id) never leave the server: the identity
// sequences are shared by all companies, so an id would hint at other companies' volume.

/** LIKE pattern for "contains", with the user's own %, _ and \ taken literally. */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// $1 org_id  $2 from  $3 to  $4 customer pattern or NULL  $5 product pattern or NULL
const MATCHED_ORDERS = `
  WITH matched AS (
    SELECT o.org_id, o.order_id, o.order_ref, o.order_date, cu.name AS customer, cu.city
    FROM public.orders AS o
    JOIN public.customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    WHERE o.org_id = $1
      AND o.order_date BETWEEN $2::date AND $3::date
      AND ($4::text IS NULL OR cu.name ILIKE $4 ESCAPE '\\')
      AND ($5::text IS NULL OR EXISTS (
        SELECT 1
        FROM public.order_items AS fi
        JOIN public.products AS fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
        WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND fp.name ILIKE $5 ESCAPE '\\'))
  )`;

/**
 * One page, newest first. Keyset pagination: $6/$7 are the last row of the previous page
 * (date and order_ref, unique per company), so a page never skips or repeats a row when new
 * orders arrive, and Postgres never counts past rows it will not return. $8 is page size + 1.
 */
export const LIST_ORDERS_PAGE_SQL = `${MATCHED_ORDERS}
  SELECT m.order_ref, to_char(m.order_date, 'YYYY-MM-DD') AS order_date, m.customer, m.city,
         count(*)::int AS lines, sum(oi.quantity)::int AS units,
         sum(oi.quantity * oi.unit_price)::numeric(12,2)::text AS order_value
  FROM matched AS m
  JOIN public.order_items AS oi ON oi.org_id = m.org_id AND oi.order_id = m.order_id
  WHERE m.org_id = $1
    AND ($6::date IS NULL OR (m.order_date, m.order_ref) < ($6::date, $7::text))
  GROUP BY m.org_id, m.order_id, m.order_ref, m.order_date, m.customer, m.city
  ORDER BY m.order_date DESC, m.order_ref DESC
  LIMIT $8::int`;

/** How many orders match the filters in all, and their value: the short summary on every page. */
export const LIST_ORDERS_TOTALS_SQL = `${MATCHED_ORDERS}
  SELECT count(DISTINCT m.order_id)::int AS orders,
         coalesce(sum(oi.quantity * oi.unit_price), 0)::numeric(12,2)::text AS revenue
  FROM matched AS m
  JOIN public.order_items AS oi ON oi.org_id = m.org_id AND oi.order_id = m.order_id
  WHERE m.org_id = $1`;

// $1 org_id  $2 from  $3 to  $4 limit + 1
const SUMMARY_LINES = `
  FROM public.orders AS o
  JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id`;
const SUMMARY_PERIOD = `o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date`;
const SUMMARY_COLUMNS = `count(DISTINCT o.order_id)::int AS orders, sum(oi.quantity)::int AS units,
         sum(oi.quantity * oi.unit_price)::numeric(12,2)::text AS revenue`;

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

export const SALES_SUMMARY_SQL: Record<SummaryGroup, string> = {
  month: `
    SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS key, ${SUMMARY_COLUMNS}
    ${SUMMARY_LINES}
    WHERE ${SUMMARY_PERIOD}
    GROUP BY 1 ORDER BY 1 LIMIT $4::int`,
  product: `
    SELECT p.name AS key, ${SUMMARY_COLUMNS}
    ${SUMMARY_LINES}
    JOIN public.products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE ${SUMMARY_PERIOD}
    GROUP BY p.product_id, p.name ORDER BY sum(oi.quantity * oi.unit_price) DESC, p.name LIMIT $4::int`,
  customer: `
    SELECT cu.name || ' (' || cu.city || ')' AS key, ${SUMMARY_COLUMNS}
    ${SUMMARY_LINES}
    JOIN public.customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    WHERE ${SUMMARY_PERIOD}
    GROUP BY cu.customer_id, cu.name, cu.city ORDER BY sum(oi.quantity * oi.unit_price) DESC, cu.name LIMIT $4::int`,
};

/** Totals for the whole period, so the model can say "top 5 of N" without a second call. */
export const SALES_TOTALS_SQL = `
  SELECT ${SUMMARY_COLUMNS}
  ${SUMMARY_LINES}
  WHERE ${SUMMARY_PERIOD}`;

// create_order. $1 is always org_id.

/** The customer by exact name (any case) or email. LIMIT 2 detects an ambiguous name. */
export const FIND_CUSTOMER_SQL = `
  SELECT customer_id, name, city
  FROM public.customers
  WHERE org_id = $1 AND (lower(name) = lower($2) OR email = lower($2))
  ORDER BY customer_id LIMIT 2`;

/** The products named in the order ($2: lower-case names), with today's list price. */
export const FIND_PRODUCTS_SQL = `
  SELECT product_id, name, list_price::text AS list_price
  FROM public.products
  WHERE org_id = $1 AND lower(name) = ANY($2::text[])`;

/** The order header. ON CONFLICT: an order_ref already used means this order exists already. */
export const INSERT_ORDER_SQL = `
  INSERT INTO public.orders (org_id, order_ref, customer_id, order_date)
  VALUES ($1, $2, $3, $4::date)
  ON CONFLICT (org_id, order_ref) DO NOTHING
  RETURNING order_id`;

/**
 * The order lines, pricing each at the product's CURRENT list price, read in this same
 * transaction: unit_price is the copy on purpose from step 05, so later price changes never
 * rewrite a past sale. $2 order_id, $3 product ids, $4 quantities (same order).
 */
export const INSERT_ITEMS_SQL = `
  INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, $2, p.product_id, x.quantity, p.list_price
  FROM unnest($3::int[], $4::int[]) AS x(product_id, quantity)
  JOIN public.products AS p ON p.org_id = $1 AND p.product_id = x.product_id
  RETURNING product_id, quantity, unit_price::text AS unit_price`;

/** open_order_form (step 09): the company's customers for the form's picker, by name; 51 = 50 + one to detect more. */
export const FORM_CUSTOMERS_SQL = `
  SELECT name, email, city
  FROM public.customers
  WHERE org_id = $1
  ORDER BY lower(name), customer_id
  LIMIT 51`;

/** open_order_form (step 09): the company's catalog with today's list price, by name. */
export const FORM_PRODUCTS_SQL = `
  SELECT name, list_price::text AS list_price
  FROM public.products
  WHERE org_id = $1
  ORDER BY lower(name), product_id
  LIMIT 51`;

// Step 11: the lines an order was actually recorded with, by its order_ref. submit_draft uses it
// when a retry finds its draft's order already saved, so it removes from the draft exactly what
// was recorded and nothing a user added since. $1 org_id  $2 order_ref
export const RECORDED_LINES_SQL = `
  SELECT p.name AS product, oi.quantity
  FROM public.orders AS o
  JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  JOIN public.products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
  WHERE o.org_id = $1 AND o.order_ref = $2`;
