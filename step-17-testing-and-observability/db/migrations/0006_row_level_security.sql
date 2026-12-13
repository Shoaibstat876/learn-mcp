-- 0006: row-level security on every business table (book lessons 19.8 and 19.9).
--
-- Each table gets ENABLE and FORCE (so even the table's owner is filtered, unless the role has
-- BYPASSRLS), and one policy for ALL commands and ALL roles:
--   USING      which rows a query may see, update or delete;
--   WITH CHECK which rows it may insert or update to.
-- Both compare org_id with app.tenant_id, which src/db/tenant-db.ts sets per transaction from
-- the verified token. current_setting(..., true) is NULL when nothing is set, and
-- org_id = NULL is never true, so a query with no company sees nothing: it fails closed.
--
-- The staging tables hold each company's old spreadsheet rows, so they are business tables too.
--
-- Not covered by policies, so closed here:
--   TRUNCATE ignores row-level security: no role may TRUNCATE these tables, not even the owner.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_lines_1nf', 'staging.orders_2nf', 'staging.products_2nf',
    'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, app_connector, CURRENT_USER', t);
  END LOOP;
END $$;
