-- 0014: the audit log (step 16). Applied to EVERY tenant database, like 0007 to 0013, so a
-- dedicated company's audit trail lives in its own database next to the data it describes.
--
-- public.audit_log: one row per tool call and per refused request (SECURITY.md, section 10).
-- A row says WHO did WHAT, WHEN, and HOW IT ENDED, and nothing else:
--
--   org_id       the company (from the verified token, never from input)
--   actor_id     the user id, or a service identity such as service:user-state-alarm
--   operation    the tool name (create_order) or protocol method (tasks/get)
--   outcome      ok | refused:<reason> | error:<code>, from a short fixed vocabulary
--   occurred_at  when, set by the database
--   audit_id     a row number for the primary key; it carries no information of its own
--
-- Never stored, by design: tool arguments, tokens, secrets, error messages, emails or any other
-- personal data. The CHECK constraints make that hard to get wrong: every column except the time
-- accepts only short, code-like text, so free text (a message, a CSV value, a token) can't fit.

CREATE TABLE public.audit_log (
  org_id       text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  audit_id     bigint GENERATED ALWAYS AS IDENTITY,
  actor_id     text NOT NULL CHECK (actor_id ~ '^([A-Za-z0-9_-]{1,64}|service:[a-z0-9-]{1,48})$'),
  operation    text NOT NULL CHECK (operation ~ '^[a-z][a-z0-9_/]{0,63}$'),
  outcome      text NOT NULL CHECK (outcome ~ '^(ok|pending:[a-z_]{1,32}|refused:[a-z_]{1,32}|error:[a-z_]{1,32})$'),
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, audit_id)
);

-- The same guard as 0006 to 0013: ENABLE + FORCE, one policy for all commands, no TRUNCATE.
DO $$
BEGIN
  ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.audit_log FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON public.audit_log AS PERMISSIVE FOR ALL TO PUBLIC
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));
  EXECUTE 'REVOKE TRUNCATE ON public.audit_log FROM PUBLIC, app_connector, CURRENT_USER';
END $$;

-- Append-only for the server: it may add rows and read its own company's rows, but never change
-- or delete one. No UPDATE, no DELETE.
GRANT SELECT, INSERT ON public.audit_log TO app_connector;
-- audit_id is an identity column: inserting a row takes the next value of its sequence.
DO $$
BEGIN
  EXECUTE format('GRANT USAGE ON SEQUENCE %s TO app_connector', pg_get_serial_sequence('public.audit_log', 'audit_id'));
END $$;

-- What a company's audit review reads: its newest entries first.
CREATE INDEX audit_log_by_time ON public.audit_log (org_id, occurred_at DESC);
