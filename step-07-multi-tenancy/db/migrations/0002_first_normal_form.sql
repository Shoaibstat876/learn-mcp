-- 0002: first normal form (1NF).
--
-- Rule: every cell holds one value, and there are no repeating groups.
-- Broken by: staging.flat_sales rows whose product_name, category_name, unit_price and quantity
-- cells hold several values separated by ";" (for example 'Black Tea 1kg; Toothpaste 150g'),
-- and by every value being text, so a price or a date cannot be checked or added up.
--
-- Fix: split each multi-value row into one row per product, trim the values and give each
-- column a real type. The key is (org_id, order_ref, product_name): one product once per order.
-- The customer and product facts are still repeated on every row; 2NF deals with that.

CREATE TABLE staging.sales_lines_1nf (
  org_id         text          NOT NULL,
  order_ref      text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category_name  text          NOT NULL,
  unit_price     numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity       integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, product_name)
);

-- The four list cells of a row must have the same number of items, or the split would pair a
-- product with the wrong price. Stop instead of guessing.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM staging.flat_sales
    WHERE cardinality(string_to_array(product_name, ';')) <> cardinality(string_to_array(category_name, ';'))
       OR cardinality(string_to_array(product_name, ';')) <> cardinality(string_to_array(unit_price, ';'))
       OR cardinality(string_to_array(product_name, ';')) <> cardinality(string_to_array(quantity, ';'))
  ) THEN
    RAISE EXCEPTION 'flat_sales has a row whose list cells have different lengths';
  END IF;
END $$;

-- unnest() with several arrays walks them side by side: item 1 of each, then item 2, and so on.
INSERT INTO staging.sales_lines_1nf
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category_name, unit_price, quantity)
SELECT f.org_id,
       trim(f.order_ref),
       trim(f.order_date)::date,
       trim(f.customer_name),
       lower(trim(f.customer_email)),
       trim(f.customer_city),
       trim(item.product_name),
       trim(item.category_name),
       trim(item.unit_price)::numeric(10,2),
       trim(item.quantity)::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category_name, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) AS item(product_name, category_name, unit_price, quantity);
