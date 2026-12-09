// Step 13: the SQL behind the sales-report Workflow and its three tools; step 14 adds the MCP task
// queries (tasks/get, tasks/update, tasks/cancel) and the size confirmation. Fixed text, typed bound
// parameters, and $1 is always the company (org_id), as in orders.ts and imports.ts: row-level
// security filters too, and test/query-check.test.ts proves the first guard is never missing.

// ---- The report row (public.reports) ----------------------------------------------------------

/**
 * A new report, written before the Workflow instance is created. $1 org $2 run $3 user $4 request
 * $5 year $6 months $7 started as a task $8 status ('starting', or 'awaiting_confirmation' for a
 * long report started as a task) $9 confirm_state $10 input_key (null when there is none)
 * $11 the task's lifetime in seconds (ignored unless $7)
 */
export const INSERT_REPORT_SQL = `
  INSERT INTO public.reports (org_id, run_id, created_by, request_id, year, months, is_task, status, stage, confirm_state, input_key, task_expires_at)
  VALUES ($1, $2, $3, $4, $5::int, $6::int, $7::boolean, $8::text,
          CASE WHEN $8::text = 'awaiting_confirmation' THEN 'waiting for your confirmation' ELSE 'starting' END,
          $9::text, $10::text, CASE WHEN $7::boolean THEN now() + make_interval(secs => $11::int) END)`;

/** The user's reports that are not finished, for the per-user limit. $2 user */
export const OPEN_REPORTS_SQL = `
  SELECT count(*)::int AS open
  FROM public.reports
  WHERE org_id = $1 AND created_by = $2 AND status IN ('starting', 'awaiting_confirmation', 'running', 'awaiting_approval')`;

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

/**
 * Step 14: closes the user's long reports still waiting for a confirmation a day and an hour after
 * they started. Their run cancels them after 24 hours; this only catches one whose Workflow never
 * started. $2 user $3 reason
 */
export const CLOSE_STALE_CONFIRMATIONS_SQL = `
  UPDATE public.reports
  SET status = 'cancelled', stage = 'cancelled', reason = $3::text, finished_at = now(), updated_at = now()
  WHERE org_id = $1 AND created_by = $2::text AND status = 'awaiting_confirmation' AND created_at < now() - interval '25 hours'`;

/** One report whose instance could not be created. $2 run $3 reason */
export const MARK_START_FAILED_SQL = `
  UPDATE public.reports
  SET status = 'failed', stage = 'not started', reason = $3, finished_at = now(), updated_at = now()
  WHERE org_id = $1 AND run_id = $2 AND status IN ('starting', 'awaiting_confirmation')`;

/**
 * The report a caller may see: by id, their own or (for an admin) anyone's in the company; or,
 * with no id, their own latest. $2 run id or null $3 caller $4 caller is admin
 */
export const REPORT_FOR_CALLER_SQL = `
  SELECT run_id, year, months, status, stage, summary, reason, created_by,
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
  SELECT created_by, year, months, status, confirm_state, reason
  FROM public.reports
  WHERE org_id = $1 AND run_id = $2
  FOR UPDATE`;

/** The run's first step: from "starting" (or a retried "running") to "running". $2 run */
export const BEGIN_RUN_SQL = `
  UPDATE public.reports
  SET status = 'running', stage = 'reading orders', updated_at = now()
  WHERE org_id = $1 AND run_id = $2 AND status IN ('starting', 'running')`;

/** Step 14: progress for the task's statusMessage, written by each page step while running. $2 run $3 stage */
export const PROGRESS_SQL = `
  UPDATE public.reports
  SET stage = $3::text, updated_at = now()
  WHERE org_id = $1 AND run_id = $2::text AND status = 'running' AND stage IS DISTINCT FROM $3::text`;

/**
 * Step 14: the size confirmation is accepted: from "awaiting_confirmation" to "running". Only once,
 * and only with the answer recorded (or, if tasks/update's own write was lost after its event went
 * out, still pending). $2 run
 */
export const CONFIRM_RUN_SQL = `
  UPDATE public.reports
  SET status = 'running', stage = 'reading orders', confirm_state = 'accepted', updated_at = now()
  WHERE org_id = $1 AND run_id = $2::text AND status = 'awaiting_confirmation' AND confirm_state IN ('pending', 'accepted')`;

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

/** Ends an unfinished run as refused, expired, failed or cancelled, with a reason. $2 run $3 status $4 stage $5 reason */
export const END_RUN_SQL = `
  UPDATE public.reports
  SET status = $3, stage = $4, reason = $5, finished_at = now(), updated_at = now()
  WHERE org_id = $1 AND run_id = $2 AND status IN ('starting', 'awaiting_confirmation', 'running', 'awaiting_approval')`;

// ---- Step 14: the report as an MCP task -------------------------------------------------------
// Owner only: a task is found only by the user who started it, in their company, while its handle
// is alive. Anything else (another company's ID, a colleague's, an expired or unknown one) finds
// no row, and tasks/* answer every one of those the same way.

/** The columns a task view needs. Times as ISO 8601 with milliseconds, in UTC. */
const TASK_COLUMNS = `
  run_id, year, months, status, stage, summary, reason, confirm_state, input_key,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at,
  (extract(epoch FROM task_expires_at - created_at) * 1000)::bigint::text AS ttl_ms,
  extract(epoch FROM now() - created_at)::int AS age_seconds`;

/** tasks/get. $2 task id $3 caller */
export const TASK_FOR_OWNER_SQL = `
  SELECT ${TASK_COLUMNS}
  FROM public.reports
  WHERE org_id = $1 AND run_id = $2::text AND created_by = $3::text AND is_task AND task_expires_at > now()`;

/** tasks/update and tasks/cancel: the same row, locked until the transaction ends. $2 task id $3 caller */
export const LOCK_TASK_SQL = `
  SELECT ${TASK_COLUMNS}
  FROM public.reports
  WHERE org_id = $1 AND run_id = $2::text AND created_by = $3::text AND is_task AND task_expires_at > now()
  FOR UPDATE`;

/** tasks/update: the user's answer, recorded once (a duplicate update matches nothing). $2 task id $3 'accepted' */
export const RECORD_ANSWER_SQL = `
  UPDATE public.reports
  SET confirm_state = $3::text, updated_at = now()
  WHERE org_id = $1 AND run_id = $2::text AND status = 'awaiting_confirmation' AND confirm_state = 'pending'`;

/**
 * tasks/cancel, a declined confirmation, or a starter who lost their membership while the task
 * waited: the task ends as cancelled, with a reason. Never from a finished report: once it is
 * saved the task has completed. $2 task id $3 reason $4 confirm_state to record, or null to keep it
 */
export const CANCEL_TASK_SQL = `
  UPDATE public.reports
  SET status = 'cancelled', stage = 'cancelled', reason = $3::text, finished_at = now(), updated_at = now(),
      confirm_state = coalesce($4::text, confirm_state)
  WHERE org_id = $1 AND run_id = $2::text AND status IN ('starting', 'awaiting_confirmation', 'running')`;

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
