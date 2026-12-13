-- 0010: background order imports (step 12). Applied to EVERY tenant database, like 0007 to 0009,
-- so a dedicated company's imports live in its own database next to its orders.
--
-- public.imports: one row per bulk_import_orders call. It is the import's persistent state: the
-- queue consumer reads and locks it before every batch, and get_import_status reads it back.
--   status: queuing  the row is written and its batches are being put on the queue
--           queued   every batch is on the queue
--           done     every row is accounted for (done or failed)               -- terminal
--           refused  the user who started it lost the right to import          -- terminal
--           failed   its batches could not all be put on the queue             -- terminal
--
-- public.import_rows: exactly one row per CSV data row once that row is settled, done or failed.
-- Its primary key (org_id, import_id, row_number) is the consumer's idempotency key: a retried or
-- duplicated message finds its rows already settled and writes nothing twice. A row that is done
-- is never changed again (the connector has no UPDATE or DELETE on this table).

CREATE TABLE public.imports (
  org_id       text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  import_id    text NOT NULL CHECK (import_id ~ '^IMP-[0-9A-F]{16}$'),
  -- Who started it (from the verified token), checked against every message's tenant envelope.
  created_by   text NOT NULL CHECK (created_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  request_id   text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 64),
  status       text NOT NULL DEFAULT 'queuing' CHECK (status IN ('queuing', 'queued', 'done', 'refused', 'failed')),
  total_rows   integer NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  batch_count  integer NOT NULL CHECK (batch_count BETWEEN 0 AND 20),
  -- Why it was refused or failed, for the user. Never an internal error text.
  reason       text CHECK (length(reason) <= 300),
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  PRIMARY KEY (org_id, import_id),
  -- A terminal import has a finish time, and only a terminal one.
  CHECK ((status IN ('done', 'refused', 'failed')) = (finished_at IS NOT NULL)),
  CHECK ((status IN ('refused', 'failed')) = (reason IS NOT NULL))
);

CREATE TABLE public.import_rows (
  org_id      text NOT NULL,
  import_id   text NOT NULL,
  row_number  integer NOT NULL CHECK (row_number BETWEEN 1 AND 1000),
  status      text NOT NULL CHECK (status IN ('done', 'failed')),
  -- The order this row recorded (done rows only).
  order_ref   text CHECK (length(order_ref) <= 40),
  reason      text CHECK (length(reason) <= 300),
  settled_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id),
  CHECK ((status = 'done') = (order_ref IS NOT NULL)),
  CHECK ((status = 'failed') = (reason IS NOT NULL))
);

-- The same guard as 0006 to 0009: ENABLE + FORCE, one policy for all commands, no TRUNCATE.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.imports', 'public.import_rows'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, app_connector, CURRENT_USER', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON public.imports, public.import_rows TO app_connector;
-- Column-level UPDATE on imports only: the state moves forward, the owner, company and size never
-- change. It also lets the consumer lock the row (SELECT ... FOR UPDATE needs an UPDATE right),
-- which makes batches of one import settle one at a time. No DELETE anywhere.
GRANT UPDATE (status, reason, finished_at) ON public.imports TO app_connector;

-- "My recent imports" for get_import_status, newest first.
CREATE INDEX imports_by_user ON public.imports (org_id, created_by, created_at DESC);
