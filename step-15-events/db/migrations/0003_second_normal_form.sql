-- 0003: second normal form (2NF).
--
-- Rule: with a composite key, every other column depends on the WHOLE key, not part of it.
-- Broken by: staging.sales_lines_1nf, key (org_id, order_ref, product_name).
--   order_date, customer_name, customer_email, customer_city depend on order_ref alone;
--   category_name depends on product_name alone.
--   Only unit_price and quantity depend on the whole key (this product, in this order).
--
-- Fix: move each partial dependency into a table keyed by the part it depends on.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

-- If one order's lines disagreed about its date or customer, DISTINCT would give two rows for
-- that order and the primary key would refuse them: the migration fails rather than guessing.
INSERT INTO staging.orders_2nf (org_id, order_ref, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.sales_lines_1nf;

CREATE TABLE staging.products_2nf (
  org_id        text NOT NULL,
  product_name  text NOT NULL,
  category_name text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

-- The spreadsheet gives one product two categories ("Beverages" on most rows, "Drinks" on a
-- few): an update anomaly. One product has one category, so keep the value most rows use.
INSERT INTO staging.products_2nf (org_id, product_name, category_name)
SELECT org_id, product_name, mode() WITHIN GROUP (ORDER BY category_name)
FROM staging.sales_lines_1nf
GROUP BY org_id, product_name;

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_ref    text          NOT NULL,
  product_name text          NOT NULL,
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, product_name),
  FOREIGN KEY (org_id, order_ref) REFERENCES staging.orders_2nf (org_id, order_ref),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.order_lines_2nf (org_id, order_ref, product_name, unit_price, quantity)
SELECT org_id, order_ref, product_name, unit_price, quantity
FROM staging.sales_lines_1nf;
