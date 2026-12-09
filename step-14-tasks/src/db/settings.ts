// SQL for the tenancy tables (migration 0007). Every query names org_id = $1 (or writes $1 as
// org_id) even though row-level security already filters by company: test/query-check.test.ts
// holds every query in src/db to that rule, so a role without RLS would still be safe.

/** The caller's placement row in the SHARED database; no row means the shared tier. */
export const PLACEMENT_SQL = "SELECT tier, db_binding FROM public.tenants WHERE org_id = $1";

/** One company's settings; no row means the defaults. */
export const GET_SETTINGS_SQL =
  "SELECT currency, fiscal_year_start_month, sales_threshold::text AS sales_threshold, updated_at FROM public.company_settings WHERE org_id = $1";

/**
 * Creates or updates one company's settings. $2..$4 are null for "leave unchanged" (the insert
 * falls back to the column defaults). $5 is the admin who made the change.
 */
export const UPSERT_SETTINGS_SQL = `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
VALUES ($1, coalesce($2, 'USD'), coalesce($3::smallint, 1), coalesce($4::numeric, 0), $5)
ON CONFLICT (org_id) DO UPDATE SET
  currency                = coalesce($2, public.company_settings.currency),
  fiscal_year_start_month = coalesce($3::smallint, public.company_settings.fiscal_year_start_month),
  sales_threshold         = coalesce($4::numeric, public.company_settings.sales_threshold),
  updated_at              = now(),
  updated_by              = $5
WHERE public.company_settings.org_id = $1
RETURNING currency, fiscal_year_start_month, sales_threshold::text AS sales_threshold, updated_at`;
