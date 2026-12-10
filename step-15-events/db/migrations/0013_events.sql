-- 0013: the events outbox (step 15). Applied to EVERY tenant database, like 0007 to 0012, so a
-- dedicated company's events live in its own database next to the orders that caused them.
--
-- public.event_outbox: one row per business event (MCP Events extension, io.modelcontextprotocol/events).
-- The row is written in the SAME transaction as the change that caused it (the transactional
-- outbox pattern): a rolled-back order writes no event, and a committed order always has its event,
-- even if the Worker stops before it can publish. Publishing happens afterwards, through the
-- learn-mcp-step-15-events queue; published_at says the event reached every subscribed member.
--
--   event_id     the event's stable id (EVT- and 32 hex characters), the eventId clients deduplicate on
--   seq          the order events were recorded in, for list_recent_events' newest-first pages
--   name         order.created | sales.threshold_reached
--   dedupe_key   what makes an event unique in its company:
--                  order.created:<order_ref>              one per order
--                  sales.threshold_reached:<YYYY-MM>      one per company per calendar month
--                UNIQUE (org_id, dedupe_key) is what stops two transactions recording the same
--                event, even at the same moment: the second waits for the first, then does nothing.
--   data         the small payload a model sees (ids and totals, never full personal data)
--   actor_user_id, request_id   who and which request caused it (the tenant envelope)
--   published_at       set once the queue consumer has delivered it to every subscribed member
--   dead_lettered_at   set when its queue message ran out of retries (the events dead-letter queue)

CREATE TABLE public.event_outbox (
  org_id            text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  event_id          text NOT NULL CHECK (event_id ~ '^EVT-[0-9A-F]{32}$'),
  seq               bigint GENERATED ALWAYS AS IDENTITY,
  name              text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  dedupe_key        text NOT NULL CHECK (length(dedupe_key) BETWEEN 1 AND 120),
  data              jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 2048),
  actor_user_id     text NOT NULL CHECK (actor_user_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  request_id        text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 64),
  created_at        timestamptz NOT NULL DEFAULT now(),
  published_at      timestamptz,
  dead_lettered_at  timestamptz,
  PRIMARY KEY (org_id, event_id),
  CONSTRAINT event_outbox_once UNIQUE (org_id, dedupe_key),
  CONSTRAINT event_outbox_seq UNIQUE (org_id, seq),
  -- The key always starts with the event's own name, so one event type can never block another.
  CONSTRAINT event_outbox_key_matches_name CHECK (starts_with(dedupe_key, name || ':')),
  -- A month key is exactly YYYY-MM.
  CONSTRAINT event_outbox_month_key CHECK (name <> 'sales.threshold_reached' OR dedupe_key ~ '^sales\.threshold_reached:[0-9]{4}-(0[1-9]|1[0-2])$')
);

-- The same guard as 0006 to 0012: ENABLE + FORCE, one policy for all commands, no TRUNCATE.
DO $$
BEGIN
  ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON public.event_outbox AS PERMISSIVE FOR ALL TO PUBLIC
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));
  EXECUTE 'REVOKE TRUNCATE ON public.event_outbox FROM PUBLIC, app_connector, CURRENT_USER';
END $$;

GRANT SELECT, INSERT ON public.event_outbox TO app_connector;
-- seq is an identity column: inserting a row takes the next value of its sequence.
DO $$
BEGIN
  EXECUTE format('GRANT USAGE ON SEQUENCE %s TO app_connector', pg_get_serial_sequence('public.event_outbox', 'seq'));
END $$;
-- Only the delivery state moves forward. The event itself (name, key, payload, who) never changes,
-- and there is no DELETE.
GRANT UPDATE (published_at, dead_lettered_at) ON public.event_outbox TO app_connector;

-- What the publisher and the recovery alarm look for: events not yet delivered.
CREATE INDEX event_outbox_unpublished ON public.event_outbox (org_id, created_at) WHERE published_at IS NULL AND dead_lettered_at IS NULL;
