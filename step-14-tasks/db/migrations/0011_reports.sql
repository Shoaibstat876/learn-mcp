-- 0011: year-end sales reports built by a Cloudflare Workflow (step 13). Applied to EVERY tenant
-- database, like 0007 to 0010, so a dedicated company's reports live next to its orders.
--
-- public.reports: one row per start_sales_report call. The Workflow instance has the same id
-- (run_id), but its own saved state is not visible to tools without trusting the caller, so this
-- row is what get_report_status and approve_report read, under row-level security, BEFORE they
-- touch the instance. It also says which step the run is on (stage), which the Workflow API does not.
--   status: starting           the row is written; the Workflow instance is being created
--           running            the Workflow is reading the year's orders
--           awaiting_approval  the report is saved; the run waits for an admin's approval
--           published          an admin approved it and both people still had the right    -- terminal
--           refused            the starter or the approver lost the right before a write    -- terminal
--           expired            no approval arrived in time                                 -- terminal
--           failed             the run could not start, or a step failed after its retries -- terminal

CREATE TABLE public.reports (
  org_id       text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  run_id       text NOT NULL CHECK (run_id ~ '^RPT-[0-9A-F]{16}$'),
  -- Who started it (from the verified token), checked against the run's tenant envelope.
  created_by   text NOT NULL CHECK (created_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  request_id   text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 64),
  year         integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status       text NOT NULL DEFAULT 'starting'
               CHECK (status IN ('starting', 'running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- The step the run is on, in words, for the model (the Workflow status has no step name).
  stage        text NOT NULL DEFAULT 'starting' CHECK (length(stage) BETWEEN 1 AND 40),
  -- The finished report (totals by month, product and customer), saved by the Workflow.
  summary      jsonb CHECK (summary IS NULL OR octet_length(summary::text) <= 65536),
  -- The admin whose approval published it.
  approved_by  text CHECK (approved_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- Why it was refused, expired or failed, for the user. Never an internal error text.
  reason       text CHECK (length(reason) <= 300),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  PRIMARY KEY (org_id, run_id),
  -- A terminal report has a finish time, and only a terminal one.
  CHECK ((status IN ('published', 'refused', 'expired', 'failed')) = (finished_at IS NOT NULL)),
  CHECK ((status IN ('refused', 'expired', 'failed')) = (reason IS NOT NULL)),
  -- Waiting for approval or published means the report exists; published means someone approved it.
  CHECK (status NOT IN ('awaiting_approval', 'published') OR summary IS NOT NULL),
  CHECK ((status = 'published') = (approved_by IS NOT NULL))
);

-- The same guard as 0006 to 0010: ENABLE + FORCE, one policy for all commands, no TRUNCATE.
ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.reports AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON public.reports FROM PUBLIC, app_connector, CURRENT_USER;

GRANT SELECT, INSERT ON public.reports TO app_connector;
-- Column-level UPDATE only: the state moves forward; the company, owner, year and id never change.
-- It also lets a Workflow step lock the row (SELECT ... FOR UPDATE needs an UPDATE right). No DELETE.
GRANT UPDATE (status, stage, summary, approved_by, reason, updated_at, finished_at) ON public.reports TO app_connector;

-- "My latest report" for get_report_status, and the open-report count in start_sales_report.
CREATE INDEX reports_by_user ON public.reports (org_id, created_by, created_at DESC);
