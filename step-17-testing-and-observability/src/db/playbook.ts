// SQL for the company playbook (migration 0009). Like every query in src/db, each names
// org_id = $1 (or writes $1 as org_id), so it stays scoped even under a role without RLS
// (test/query-check.test.ts holds them to that rule).

/** The caller's playbook; no row means no admin has set one yet. */
export const GET_PLAYBOOK_SQL =
  "SELECT monthly_sales_target::text AS monthly_sales_target, product_terms, signoff_steps, revision, updated_at FROM public.company_playbooks WHERE org_id = $1";

/** Step 16: locks the company's playbook row if it exists, inside the write transaction (see LOCK_DOCUMENT_SQL). */
export const LOCK_PLAYBOOK_SQL = "SELECT 1 FROM public.company_playbooks WHERE org_id = $1 FOR UPDATE";

/**
 * Sets the whole playbook ($2 target or null, $3 and $4 JSON arrays) and counts the revision up.
 * $5 is the admin who made the change. The WHERE keeps the update to the caller's own row.
 */
export const UPSERT_PLAYBOOK_SQL = `INSERT INTO public.company_playbooks (org_id, monthly_sales_target, product_terms, signoff_steps, updated_by)
VALUES ($1, $2::numeric, $3::jsonb, $4::jsonb, $5)
ON CONFLICT (org_id) DO UPDATE SET
  monthly_sales_target = $2::numeric,
  product_terms        = $3::jsonb,
  signoff_steps        = $4::jsonb,
  revision             = public.company_playbooks.revision + 1,
  updated_at           = now(),
  updated_by           = $5
WHERE public.company_playbooks.org_id = $1
RETURNING monthly_sales_target::text AS monthly_sales_target, product_terms, signoff_steps, revision, updated_at`;
