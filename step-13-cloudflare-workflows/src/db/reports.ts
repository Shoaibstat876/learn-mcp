// Step 13: the SQL behind the sales-report Workflow and its three tools. Fixed text, typed bound
// parameters, and $1 is always the company (org_id), as in orders.ts and imports.ts: row-level
// security filters too, and test/query-check.test.ts proves the first guard is never missing.

// ---- The report row (public.reports) ----------------------------------------------------------

/** A new report, written before the Workflow instance is created. $1 org $2 run $3 user $4 request $5 year */
export const INSERT_REPORT_SQL = `
  INSERT INTO public.reports (org_id, run_id, created_by, request_id, year)
  VALUES ($1, $2, $3, $4, $5::int)`;

/** The user's reports that are not finished, for the per-user limit. $2 user */
export const OPEN_REPORTS_SQL = `
  SELECT count(*)::int AS open
  FROM public.reports
  WHERE org_id = $1 AND created_by = $2 AND status IN ('starting', 'running', 'awaiting_approval')`;

/**
 * Closes the user's reports whose Workflow never started (still "starting" after 10 minutes: the
 * create call failed and so did marking it failed, or the Worker stopped in between). The run's
 * first step only proceeds from "starting" or "running", so a late instance does nothing.
 * $2 user $3 reason
 */
export const CLOSE_STALE_STARTS_SQL = `
  UPDATE public.reports
  SET status = 'failed', stage = 'not started', reason = $3, finished_at = now(), updated_at = now()
  WHERE org_id = $1 AND created_by = $2 AND status = 'starting' AND created_at < now() - interval '10 minutes'`;

/** One report whose instance could not be created. $2 run $3 reason */
export const MARK_START_FAILED_SQL = `
  UPDATE public.reports
  SET status = 'failed', stage = 'not started', reason = $3, finished_at = now(), updated_at = now()
  WHERE org_id = $1 AND run_id = $2 AND status = 'starting'`;

/**
 * The report a caller may see: by id, their own or (for an admin) anyone's in the company; or,
 * with no id, their own latest. $2 run id or null $3 caller $4 caller is admin
 */
export const REPORT_FOR_CALLER_SQL = `
  SELECT run_id, year, status, stage, summary, reason, created_by,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
         to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at,
         extract(epoch FROM now() - created_at)::int AS age_seconds
  FROM public.reports
  WHERE org_id = $1
    AND (($2::text IS NULL AND created_by = $3::text) OR (run_id = $2::text AND (created_by = $3::text OR $4::boolean)))
  ORDER BY created_at DESC
  LIMIT 1`;

/** Locks the report for one Workflow step, so two attempts of a step can never both write. $2 run */
export const LOCK_REPORT_SQL = `
  SELECT created_by, year, status, reason
  FROM public.reports
  WHERE org_id = $1 AND run_id = $2
  FOR UPDATE`;

/** The run's first step: from "starting" (or a retried "running") to "running". $2 run */
export const BEGIN_RUN_SQL = `
  UPDATE public.reports
  SET status = 'running', stage = 'reading orders', updated_at = now()
  WHERE org_id = $1 AND run_id = $2 AND status IN ('starting', 'running')`;

/** Saves the finished report. Only from "running": a retry after it was saved changes nothing. $2 run $3 summary */
export const SAVE_REPORT_SQL = `
  UPDATE public.reports
  SET status = 'awaiting_approval', stage = 'waiting for approval', summary = $3::jsonb, updated_at = now()
  WHERE org_id = $1 AND run_id = $2 AND status = 'running'`;

/** Publishes the saved report. Only from "awaiting_approval", so it happens once. $2 run $3 approver */
export const PUBLISH_REPORT_SQL = `
  UPDATE public.reports
  SET status = 'published', stage = 'published', approved_by = $3, finished_at = now(), updated_at = now()
  WHERE org_id = $1 AND run_id = $2 AND status = 'awaiting_approval'`;

/** Ends an unfinished run as refused, expired or failed, with a reason. $2 run $3 status $4 stage $5 reason */
export const END_RUN_SQL = `
  UPDATE public.reports
  SET status = $3, stage = $4, reason = $5, finished_at = now(), updated_at = now()
  WHERE org_id = $1 AND run_id = $2 AND status IN ('starting', 'running', 'awaiting_approval')`;

// ---- Reading the year's orders in pages --------------------------------------------------------

/**
 * One page of the year's orders, by order id (keyset pagination). Each order falls in exactly one
 * page, so totals per page add up to the year's totals. $2 from (inclusive) $3 to (exclusive)
 * $4 last order id of the previous page (0 for the first) $5 page size
 */
export const REPORT_PAGE_ORDERS_SQL = `
  SELECT o.order_id
  FROM public.orders AS o
  WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date AND o.order_id > $4::int
  ORDER BY o.order_id
  LIMIT $5::int`;

/**
 * Totals for one page of orders: by month, by product, by customer and overall (GROUPING SETS).
 * Revenue in cents as text (exact; unit prices have two decimals). HAVING drops the empty overall
 * row when no order matches. $2 the page's order ids
 */
export const REPORT_PAGE_TOTALS_SQL = `
  WITH lines AS (
    SELECT o.order_id,
           to_char(o.order_date, 'YYYY-MM') AS month,
           p.product_id, p.name AS product,
           cu.customer_id, cu.name || ' (' || cu.city || ')' AS customer,
           oi.quantity, oi.quantity * oi.unit_price AS amount
    FROM public.orders AS o
    JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    JOIN public.products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    JOIN public.customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    WHERE o.org_id = $1 AND o.order_id = ANY($2::int[])
  )
  SELECT CASE WHEN GROUPING(month) = 0 THEN 'month'
              WHEN GROUPING(product_id) = 0 THEN 'product'
              WHEN GROUPING(customer_id) = 0 THEN 'customer'
              ELSE 'total' END AS kind,
         coalesce(month, product_id::text, customer_id::text, '') AS id,
         coalesce(month, product, customer, '') AS name,
         count(DISTINCT order_id)::int AS orders,
         sum(quantity)::int AS units,
         (sum(amount) * 100)::bigint::text AS cents
  FROM lines
  GROUP BY GROUPING SETS ((month), (product_id, product), (customer_id, customer), ())
  HAVING count(*) > 0`;
