// Step 16: the SQL behind the audit log (db/migrations/0014_audit_log.sql). Fixed text, typed bound
// parameters, and $1 is always the company (org_id), as in the other src/db modules: row-level
// security filters too. The time is set by the database (occurred_at DEFAULT now()).

/** One audit entry. $1 org $2 actor (user id or service identity) $3 operation $4 outcome */
export const INSERT_AUDIT_SQL = `
  INSERT INTO public.audit_log (org_id, actor_id, operation, outcome)
  VALUES ($1, $2, $3, $4)`;

/** A company's newest audit entries, for review and tests. $1 org $2 how many */
export const RECENT_AUDIT_SQL = `
  SELECT org_id, actor_id, operation, outcome, occurred_at
  FROM public.audit_log
  WHERE org_id = $1
  ORDER BY occurred_at DESC, audit_id DESC
  LIMIT $2`;
