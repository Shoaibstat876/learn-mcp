-- 0009: the company playbook (step 10). Applied to EVERY tenant database, like 0007 and 0008.
--
-- public.company_playbooks: one row per company that has set a playbook (no row means "not set
-- yet"). The server renders it into the company-playbook skill as QUOTED DATA, never as
-- instructions. Admins edit it through update_company_playbook; members only read it.
--
-- The lists are JSON arrays of short strings. The tool's Zod schema is the precise check
-- (item count, length, no control or invisible characters); these CHECKs are the database's own
-- backstop, so a bug or a future tool cannot store an oversized or malformed playbook.

CREATE TABLE public.company_playbooks (
  org_id               text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  monthly_sales_target numeric(14, 2) CHECK (monthly_sales_target >= 0),
  product_terms        jsonb NOT NULL DEFAULT '[]'::jsonb
                       CHECK (jsonb_typeof(product_terms) = 'array' AND jsonb_array_length(product_terms) <= 8 AND octet_length(product_terms::text) <= 4000),
  signoff_steps        jsonb NOT NULL DEFAULT '[]'::jsonb
                       CHECK (jsonb_typeof(signoff_steps) = 'array' AND jsonb_array_length(signoff_steps) <= 6 AND octet_length(signoff_steps::text) <= 3000),
  -- Goes up by one on every change, so clients (and people) can tell versions apart.
  revision             integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  updated_by           text NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,64}$')
);

-- The same guard as 0006 and 0007: ENABLE + FORCE, one policy for all commands, no TRUNCATE.
ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_playbooks AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON public.company_playbooks FROM PUBLIC, app_connector, CURRENT_USER;

GRANT SELECT, INSERT ON public.company_playbooks TO app_connector;
-- Column-level UPDATE only: the connector can never move a playbook to another org_id. No DELETE.
GRANT UPDATE (monthly_sales_target, product_terms, signoff_steps, revision, updated_at, updated_by) ON public.company_playbooks TO app_connector;
