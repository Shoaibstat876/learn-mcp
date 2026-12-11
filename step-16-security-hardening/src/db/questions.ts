// The ten business questions the model may ask. Each is ONE fixed SQL statement, written and
// reviewed here; the model only picks a name and fills in typed parameters. It can never send SQL.
//
// Every query takes the same four parameters, always bound by the driver, never pasted in:
//   $1 org_id   the caller's company, from the verified token (never from tool input)
//   $2 from     first day of the period (date, inclusive)
//   $3 to       last day of the period (date, inclusive)
//   $4 limit    the most rows to fetch (one more than asked, to detect truncation)
// Every join matches org_id as well as the id, so one company's rows never meet another's.
// Dates come back as text (to_char) and money as text with two decimals, so nothing is shifted
// by a time zone or rounded by JavaScript numbers.

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "unsold_products",
  "largest_orders",
  "monthly_order_count",
] as const;
export type QuestionName = (typeof QUESTION_NAMES)[number];

export interface Question {
  /** One line the model reads to pick the right question. */
  readonly description: string;
  /** Rows returned when the caller does not set a limit. */
  readonly defaultLimit: number;
  readonly sql: string;
}

// Shared fragments. LINES joins each order line to its order for the period filter.
const LINES = `
  FROM public.orders AS o
  JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id`;
const IN_PERIOD = `o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date`;
const REVENUE = `sum(oi.quantity * oi.unit_price)::numeric(12,2)::text`;

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    description: "Revenue per calendar month, oldest first.",
    defaultLimit: 24,
    sql: `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month, ${REVENUE} AS revenue
      ${LINES}
      WHERE ${IN_PERIOD}
      GROUP BY 1 ORDER BY 1 LIMIT $4::int`,
  },
  top_products: {
    description: "Products ranked by revenue, with units sold.",
    defaultLimit: 10,
    sql: `
      SELECT p.name AS product, c.name AS category, sum(oi.quantity)::int AS units, ${REVENUE} AS revenue
      ${LINES}
      JOIN public.products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE ${IN_PERIOD}
      GROUP BY p.name, c.name ORDER BY sum(oi.quantity * oi.unit_price) DESC, p.name LIMIT $4::int`,
  },
  best_customers: {
    description: "Customers ranked by revenue, with their city and number of orders.",
    defaultLimit: 10,
    sql: `
      SELECT cu.name AS customer, cu.city, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
      ${LINES}
      JOIN public.customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE ${IN_PERIOD}
      GROUP BY cu.customer_id, cu.name, cu.city ORDER BY sum(oi.quantity * oi.unit_price) DESC, cu.name LIMIT $4::int`,
  },
  revenue_by_category: {
    description: "Revenue and units per product category.",
    defaultLimit: 10,
    sql: `
      SELECT c.name AS category, sum(oi.quantity)::int AS units, ${REVENUE} AS revenue
      ${LINES}
      JOIN public.products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE ${IN_PERIOD}
      GROUP BY c.name ORDER BY sum(oi.quantity * oi.unit_price) DESC, c.name LIMIT $4::int`,
  },
  revenue_by_city: {
    description: "Revenue per customer city (each customer's current city), with the number of customers.",
    defaultLimit: 10,
    sql: `
      SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers, ${REVENUE} AS revenue
      ${LINES}
      JOIN public.customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE ${IN_PERIOD}
      GROUP BY cu.city ORDER BY sum(oi.quantity * oi.unit_price) DESC, cu.city LIMIT $4::int`,
  },
  average_order_value: {
    description: "Number of orders, total revenue and average revenue per order (one row).",
    defaultLimit: 1,
    sql: `
      SELECT count(*)::int AS orders,
             coalesce(sum(order_value), 0)::numeric(12,2)::text AS revenue,
             coalesce(avg(order_value), 0)::numeric(12,2)::text AS average_order_value
      FROM (
        SELECT sum(oi.quantity * oi.unit_price) AS order_value
        ${LINES}
        WHERE ${IN_PERIOD}
        GROUP BY o.order_id
      ) AS per_order
      LIMIT $4::int`,
  },
  repeat_customers: {
    description: "Customers who ordered more than once, with their first and last order dates.",
    defaultLimit: 10,
    sql: `
      SELECT cu.name AS customer, count(*)::int AS orders,
             to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
      FROM public.orders AS o
      JOIN public.customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE ${IN_PERIOD}
      GROUP BY cu.customer_id, cu.name HAVING count(*) > 1
      ORDER BY count(*) DESC, cu.name LIMIT $4::int`,
  },
  unsold_products: {
    description: "Catalog products with no sales in the period, with their list price.",
    defaultLimit: 10,
    sql: `
      SELECT p.name AS product, c.name AS category, p.list_price::text AS list_price
      FROM public.products AS p
      JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1
        AND NOT EXISTS (
          SELECT 1 ${LINES}
          WHERE oi.org_id = p.org_id AND oi.product_id = p.product_id
            AND o.order_date BETWEEN $2::date AND $3::date)
      ORDER BY p.name LIMIT $4::int`,
  },
  largest_orders: {
    description: "The biggest orders by value, with date, customer and number of lines.",
    defaultLimit: 10,
    sql: `
      SELECT o.order_ref, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, cu.name AS customer,
             count(*)::int AS lines, ${REVENUE} AS order_value
      ${LINES}
      JOIN public.customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE ${IN_PERIOD}
      GROUP BY o.order_id, o.order_ref, o.order_date, cu.name
      ORDER BY sum(oi.quantity * oi.unit_price) DESC, o.order_ref LIMIT $4::int`,
  },
  monthly_order_count: {
    description: "Number of orders per calendar month, oldest first.",
    defaultLimit: 24,
    sql: `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month, count(*)::int AS orders
      FROM public.orders AS o
      WHERE ${IN_PERIOD}
      GROUP BY 1 ORDER BY 1 LIMIT $4::int`,
  },
};

/** The widest period, used when the caller gives no dates. */
export const ALL_TIME = { from: "2000-01-01", to: "2099-12-31" } as const;
export const MAX_LIMIT = 24;
