-- 0007: multi-tenancy (step 07). Applied to EVERY tenant database (npm run migrate:test / :live
-- run it on the shared database and on each dedicated one), so every database has the same shape.
--
-- public.tenants: where a company's business data lives. Only companies that are NOT on the
-- shared tier need a row; no row means shared. It is read in the SHARED database only, under
-- row-level security like every business table, so a request can read its own company's row and
-- nothing else. Rows are written by the owner (scripts/seed-company.ts), never by the Worker.
--
-- public.company_settings: per-company settings, the source of truth behind the KV cache.
-- The connector may insert and update them (admin-only tools), never delete or truncate.

CREATE TABLE public.tenants (
  org_id     text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  tier       text NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  db_binding text NOT NULL CHECK (db_binding IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- The shared tier always uses the shared binding; a dedicated tier never does.
  CHECK ((tier = 'shared') = (db_binding = 'HYPERDRIVE'))
);

CREATE TABLE public.company_settings (
  org_id                  text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  currency                text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         numeric(12, 2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              text NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,64}$')
);

-- The same guard as 0006: ENABLE + FORCE, one policy for all commands, no TRUNCATE.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.tenants', 'public.company_settings'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, app_connector, CURRENT_USER', t);
  END LOOP;
END $$;

-- Only the owner and the connector (granted CONNECT by 0005) may connect to a tenant database.
DO $$
BEGIN
  EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', current_database());
END $$;

GRANT SELECT ON public.tenants TO app_connector;
GRANT SELECT, INSERT ON public.company_settings TO app_connector;
-- Column-level UPDATE only: the connector can never move a row to another org_id, even before
-- the policy's WITH CHECK would refuse it.
GRANT UPDATE (currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by) ON public.company_settings TO app_connector;
