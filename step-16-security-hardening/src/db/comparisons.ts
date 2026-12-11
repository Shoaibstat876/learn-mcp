// The same question, asked of the old flat spreadsheet (staging.flat_sales) and of the
// normalized tables, for the caller's company only ($1, from the verified token). Each pair
// returns rows of (key, revenue) so they can be compared line by line.
//
// The flat table stores everything as text and some cells hold several products ("A; B").
// Its queries skip those rows (they cannot be added up without splitting them first) and the
// anomaly query reports how many were skipped: that gap is itself one of the differences.

const FLAT_LINES = `
  WITH lines AS (
    SELECT *, CASE WHEN product_name LIKE '%;%' THEN NULL
                   ELSE quantity::integer * unit_price::numeric END AS line_revenue
    FROM staging.flat_sales WHERE org_id = $1)`;
const NORMAL_LINES = `
  FROM public.orders AS o
  JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  JOIN public.customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN public.products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
  JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE o.org_id = $1`;
const NORMAL_REVENUE = `sum(oi.quantity * oi.unit_price)::numeric(12,2)::text`;
const FLAT_REVENUE = `coalesce(sum(line_revenue), 0)::numeric(12,2)::text`;

export const COMPARISONS = {
  revenue_by_city: {
    description: "Revenue per customer city.",
    flat: `${FLAT_LINES} SELECT customer_city AS key, ${FLAT_REVENUE} AS revenue FROM lines GROUP BY 1 ORDER BY 1`,
    normalized: `SELECT cu.city AS key, ${NORMAL_REVENUE} AS revenue ${NORMAL_LINES} GROUP BY 1 ORDER BY 1`,
  },
  best_customers: {
    description: "Revenue per customer, labelled with the customer's city.",
    flat: `${FLAT_LINES} SELECT customer_name || ' (' || customer_city || ')' AS key, ${FLAT_REVENUE} AS revenue
           FROM lines GROUP BY 1 ORDER BY 1`,
    normalized: `SELECT cu.name || ' (' || cu.city || ')' AS key, ${NORMAL_REVENUE} AS revenue ${NORMAL_LINES} GROUP BY 1 ORDER BY 1`,
  },
  revenue_by_category: {
    description: "Revenue per product category.",
    flat: `${FLAT_LINES} SELECT category_name AS key, ${FLAT_REVENUE} AS revenue FROM lines
           WHERE category_name NOT LIKE '%;%' GROUP BY 1 ORDER BY 1`,
    normalized: `SELECT c.name AS key, ${NORMAL_REVENUE} AS revenue ${NORMAL_LINES} GROUP BY 1 ORDER BY 1`,
  },
  monthly_revenue: {
    description: "Revenue per calendar month.",
    flat: `${FLAT_LINES} SELECT left(order_date, 7) AS key, ${FLAT_REVENUE} AS revenue FROM lines GROUP BY 1 ORDER BY 1`,
    normalized: `SELECT to_char(o.order_date, 'YYYY-MM') AS key, ${NORMAL_REVENUE} AS revenue ${NORMAL_LINES} GROUP BY 1 ORDER BY 1`,
  },
} as const;
export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

/** The flat table's anomalies for this company, found by query rather than written by hand. */
export const ANOMALIES_SQL = `
  SELECT
    (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1 AND product_name LIKE '%;%') AS multi_value_rows,
    (SELECT coalesce(json_agg(x ORDER BY x.customer), '[]') FROM (
       SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ', ') AS cities
       FROM staging.flat_sales WHERE org_id = $1
       GROUP BY customer_name HAVING count(DISTINCT customer_city) > 1) AS x) AS customers_with_several_cities,
    (SELECT coalesce(json_agg(x ORDER BY x.product), '[]') FROM (
       SELECT product_name AS product, string_agg(DISTINCT category_name, ', ') AS categories
       FROM staging.flat_sales WHERE org_id = $1 AND product_name NOT LIKE '%;%'
       GROUP BY product_name HAVING count(DISTINCT category_name) > 1) AS x) AS products_with_several_categories,
    (SELECT coalesce(json_agg(customer_name ORDER BY customer_name), '[]') FROM (
       SELECT customer_name FROM staging.flat_sales WHERE org_id = $1
       GROUP BY customer_name HAVING count(*) = 1) AS x) AS customers_stored_in_one_row`;
