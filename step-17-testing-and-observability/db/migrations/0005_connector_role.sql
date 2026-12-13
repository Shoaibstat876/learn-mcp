-- 0005: the connector role, the only role the Worker uses (through Hyperdrive).
--
-- Created here in SQL, not in the Neon Console: a role made in the Console or API joins
-- neon_superuser and gets BYPASSRLS, which would skip every row-level security policy.
-- This role can read the business tables and record orders. It cannot change the schema,
-- read the migration log, TRUNCATE anything, or skip row-level security.
--
-- No password here: migrations are committed. scripts/migrate.ts sets it afterwards from a
-- git-ignored file (Neon accepts only a plaintext password, over the TLS connection).
-- Neon roles belong to a branch, so this runs on every branch (and again after a test reset).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_connector') THEN
    CREATE ROLE app_connector LOGIN;
  END IF;
END $$;

-- Stated every time, so a role that already existed is brought back to exactly this.
-- SUPERUSER and REPLICATION are off for every new role and only a role holding them could turn
-- them on (Postgres 16+ will not even let the owner name them here), so they are not listed:
-- test/connector-role.test.ts checks all of them, BYPASSRLS first.
ALTER ROLE app_connector WITH LOGIN NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS CONNECTION LIMIT 20;
-- The safety limits travel with the role, so they hold through Hyperdrive's pool too.
ALTER ROLE app_connector SET statement_timeout = '5s';
ALTER ROLE app_connector SET idle_in_transaction_session_timeout = '15s';

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO app_connector', current_database());
END $$;

GRANT USAGE ON SCHEMA public, staging TO app_connector;

-- Read: the five business tables and the old spreadsheet's tables (compare_designs).
GRANT SELECT ON public.categories, public.customers, public.products, public.orders, public.order_items TO app_connector;
GRANT SELECT ON staging.flat_sales, staging.sales_lines_1nf, staging.orders_2nf, staging.products_2nf,
  staging.order_lines_2nf TO app_connector;

-- Write: create_order records an order and its lines. Nothing else is written, so no UPDATE
-- or DELETE anywhere, and no write to the catalog or the staging tables.
GRANT INSERT ON public.orders, public.order_items TO app_connector;
DO $$
BEGIN
  EXECUTE format('GRANT USAGE ON SEQUENCE %s TO app_connector', pg_get_serial_sequence('public.orders', 'order_id'));
END $$;

-- The migration log is not business data: nobody but the owner reads it.
REVOKE ALL ON public.schema_migrations FROM PUBLIC;
-- Nobody may create objects in these schemas except the owner (PUBLIC lost CREATE on public in
-- Postgres 15; staging is stated explicitly).
REVOKE CREATE ON SCHEMA public, staging FROM PUBLIC;
