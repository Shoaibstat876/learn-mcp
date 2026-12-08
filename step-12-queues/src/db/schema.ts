// The SQL behind describe_schema. It reads Postgres's own catalog, not business rows, for the
// five normalized tables and the flat spreadsheet they replaced (kept for comparison). The
// 1NF/2NF tables in staging are the walkthrough, not the design, so they are left out.
// Columns and keys only: no sample rows and no indexes, so the result stays small.

const DESCRIBED = `('public','categories'),('public','customers'),('public','products'),
                   ('public','orders'),('public','order_items'),('staging','flat_sales')`;

export const SCHEMA_SQL = `
  SELECT n.nspname || '.' || c.relname AS "table",
         coalesce(obj_description(c.oid, 'pg_class'), '') AS description,
         (SELECT json_agg(json_build_object(
                   'name', a.attname,
                   'type', format_type(a.atttypid, a.atttypmod),
                   'required', a.attnotnull) ORDER BY a.attnum)
            FROM pg_attribute AS a
           WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
         (SELECT coalesce(json_agg(json_build_object(
                   'kind', CASE con.contype WHEN 'p' THEN 'primary key' WHEN 'f' THEN 'foreign key' ELSE 'unique' END,
                   'definition', pg_get_constraintdef(con.oid)) ORDER BY con.contype DESC, con.conname), '[]')
            FROM pg_constraint AS con
           WHERE con.conrelid = c.oid AND con.contype IN ('p', 'f', 'u')) AS keys
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
   WHERE (n.nspname, c.relname) IN (${DESCRIBED})
   ORDER BY n.nspname = 'staging', array_position(
     ARRAY['categories','customers','products','orders','order_items','flat_sales'], c.relname::text)`;
