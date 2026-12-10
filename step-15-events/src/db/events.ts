// Step 15: the SQL behind events (migration 0013). As everywhere in src/db, every query names
// org_id = $1 (or writes $1 as org_id) even though row-level security already filters by company:
// test/query-check.test.ts holds every query here to that rule.

/** Records one event in the outbox, in the caller's transaction. Nothing when its key exists. */
export const INSERT_EVENT_SQL = `
  INSERT INTO public.event_outbox (org_id, event_id, name, dedupe_key, data, actor_user_id, request_id)
  VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
  ON CONFLICT (org_id, dedupe_key) DO NOTHING
  RETURNING event_id`;

/**
 * Serialises threshold checks for one company and one month (a transaction-level advisory lock,
 * released at COMMIT or ROLLBACK). Taken AFTER the order is inserted and BEFORE the month's total
 * is read, so of two concurrent orders the second reads the total only after the first commits,
 * and sees both. No table is read here, so no company filter applies.
 */
export const LOCK_MONTH_SQL = "SELECT pg_advisory_xact_lock(hashtextextended('event-threshold:' || $1::text || ':' || $2::text, 0))";

/** The company's sales in one calendar month ($2 is its first day), as exact text. */
export const MONTH_TOTAL_SQL = `
  SELECT coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14, 2)::text AS total
  FROM public.orders AS o
  JOIN public.order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < ($2::date + interval '1 month')`;

/** The company's threshold and currency; no row means the defaults (threshold 0 = off, USD). */
export const EVENT_SETTINGS_SQL = "SELECT sales_threshold::text AS sales_threshold, currency FROM public.company_settings WHERE org_id = $1";

/** These events, if recorded, and how far each got (the publisher and the recovery alarm). */
export const EVENTS_BY_ID_SQL = `
  SELECT event_id, name, data, created_at, published_at IS NOT NULL AS published, dead_lettered_at IS NOT NULL AS dead
  FROM public.event_outbox
  WHERE org_id = $1 AND event_id = ANY($2::text[])`;

/** Marks these events delivered (once). */
export const MARK_PUBLISHED_SQL = `
  UPDATE public.event_outbox SET published_at = now()
  WHERE org_id = $1 AND event_id = ANY($2::text[]) AND published_at IS NULL
  RETURNING event_id`;

/** Marks these events dead-lettered, unless they were delivered after all. */
export const MARK_DEAD_SQL = `
  UPDATE public.event_outbox SET dead_lettered_at = now()
  WHERE org_id = $1 AND event_id = ANY($2::text[]) AND published_at IS NULL AND dead_lettered_at IS NULL
  RETURNING event_id`;

/**
 * list_recent_events: the company's events, newest first. $2 an event name or null for both,
 * $3 the seq to page below or null for the newest, $4 the page size (one more to detect a next page).
 */
export const RECENT_EVENTS_SQL = `
  SELECT event_id, seq::text AS seq, name, data, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS timestamp,
         published_at IS NOT NULL AS published
  FROM public.event_outbox
  WHERE org_id = $1 AND ($2::text IS NULL OR name = $2::text) AND ($3::bigint IS NULL OR seq < $3::bigint)
  ORDER BY seq DESC
  LIMIT $4::int`;
