// Step 12: the SQL behind bulk_import_orders, its queue consumers and get_import_status. Fixed
// text, typed bound parameters, and $1 is always the company (org_id), as in orders.ts: row-level
// security filters too, and test/query-check.test.ts proves the first guard is never missing.

/** A new import, written before any message is sent. $1 org $2 import $3 user $4 request $5 rows $6 batches */
export const INSERT_IMPORT_SQL = `
  INSERT INTO public.imports (org_id, import_id, created_by, request_id, total_rows, batch_count)
  VALUES ($1, $2, $3, $4, $5::int, $6::int)`;

/**
 * Rows settled as failed, with a reason each. ON CONFLICT DO NOTHING: a row that is already
 * settled (done, or failed earlier) keeps its first outcome, so a late or repeated message can
 * never turn a done row into a failed one. $3 row numbers $4 reasons (same order).
 */
export const INSERT_FAILED_ROWS_SQL = `
  INSERT INTO public.import_rows (org_id, import_id, row_number, status, reason)
  SELECT $1, $2, x.row_number, 'failed', x.reason
  FROM unnest($3::int[], $4::text[]) AS x(row_number, reason)
  ON CONFLICT (org_id, import_id, row_number) DO NOTHING`;

/** One row settled as done, in the same transaction as the order it recorded. */
export const INSERT_DONE_ROW_SQL = `
  INSERT INTO public.import_rows (org_id, import_id, row_number, status, order_ref)
  VALUES ($1, $2, $3::int, 'done', $4)
  ON CONFLICT (org_id, import_id, row_number) DO NOTHING`;

/**
 * Locks the import for this transaction: batches of one import settle one at a time, so two
 * consumers can never both decide the import is complete, or race a refusal.
 */
export const LOCK_IMPORT_SQL = `
  SELECT created_by, status, total_rows
  FROM public.imports
  WHERE org_id = $1 AND import_id = $2
  FOR UPDATE`;

/** Which of these rows are already settled (by an earlier delivery of the same message). */
export const SETTLED_ROWS_SQL = `
  SELECT row_number
  FROM public.import_rows
  WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[])`;

/** Every batch is on the queue. Only from queuing: a fast consumer may have finished it already. */
export const MARK_QUEUED_SQL = `
  UPDATE public.imports SET status = 'queued'
  WHERE org_id = $1 AND import_id = $2 AND status = 'queuing'`;

/** The producer could not queue every batch. Only from a non-terminal state. $3 reason */
export const MARK_FAILED_SQL = `
  UPDATE public.imports SET status = 'failed', reason = $3, finished_at = now()
  WHERE org_id = $1 AND import_id = $2 AND status IN ('queuing', 'queued')`;

/** The user who started it may no longer import. Only from a non-terminal state. $3 reason */
export const MARK_REFUSED_SQL = `
  UPDATE public.imports SET status = 'refused', reason = $3, finished_at = now()
  WHERE org_id = $1 AND import_id = $2 AND status IN ('queuing', 'queued')`;

/** Done once every row is settled, whatever the mix of done and failed. Run under the lock. */
export const FINISH_IF_COMPLETE_SQL = `
  UPDATE public.imports AS i SET status = 'done', finished_at = now()
  WHERE i.org_id = $1 AND i.import_id = $2 AND i.status IN ('queuing', 'queued')
    AND (SELECT count(*) FROM public.import_rows AS r WHERE r.org_id = $1 AND r.import_id = $2) = i.total_rows`;

/**
 * Reconciliation (src/imports/reconcile.ts): every row of the import that is still unsettled is
 * settled as failed. Rows already settled (done or failed) keep their outcome. $3 reason
 */
export const SETTLE_UNSETTLED_SQL = `
  INSERT INTO public.import_rows (org_id, import_id, row_number, status, reason)
  SELECT $1, $2, g.row_number, 'failed', $3
  FROM public.imports AS i, generate_series(1, i.total_rows) AS g(row_number)
  WHERE i.org_id = $1 AND i.import_id = $2
  ON CONFLICT (org_id, import_id, row_number) DO NOTHING`;

/**
 * One import of the caller's (the newest if $3 is NULL), with its row counts. Only imports the
 * caller started: $2 is the user from the token, never from tool input.
 */
export const IMPORT_STATUS_SQL = `
  SELECT i.import_id, i.status, i.total_rows, i.reason,
         to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
         to_char(i.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at,
         (extract(epoch FROM now() - i.created_at))::int AS age_seconds,
         (SELECT count(*) FROM public.import_rows AS r WHERE r.org_id = $1 AND r.import_id = i.import_id AND r.status = 'done')::int AS rows_done,
         (SELECT count(*) FROM public.import_rows AS r WHERE r.org_id = $1 AND r.import_id = i.import_id AND r.status = 'failed')::int AS rows_failed
  FROM public.imports AS i
  WHERE i.org_id = $1 AND i.created_by = $2 AND ($3::text IS NULL OR i.import_id = $3::text)
  ORDER BY i.created_at DESC
  LIMIT 1`;

/** The first failed rows of one import, by row number. $3 limit */
export const FAILED_ROWS_SQL = `
  SELECT row_number, reason
  FROM public.import_rows
  WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
  ORDER BY row_number
  LIMIT $3::int`;
