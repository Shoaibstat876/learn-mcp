// The SQL that copies the demo company's sample sales into another company ($1). Shared by
// scripts/seed-company.ts and the tests, which seed each synthetic test company the same way.
// Ids are kept: every key includes org_id, so the same ids under another company never clash.
// Order matters: parents (categories, customers) before the rows that point at them.

export const DEMO_ORG = "demo-stockroom";

export const COPY_STATEMENTS: readonly (readonly [table: string, sql: string])[] = [
  ["flat_sales", `INSERT INTO staging.flat_sales
     SELECT $1, row_no, order_ref, order_date, customer_name, customer_email, customer_city,
            product_name, category_name, unit_price, quantity
     FROM staging.flat_sales WHERE org_id = '${DEMO_ORG}'`],
  ["categories", `INSERT INTO public.categories (org_id, category_id, name)
     SELECT $1, category_id, name FROM public.categories WHERE org_id = '${DEMO_ORG}'`],
  ["customers", `INSERT INTO public.customers (org_id, customer_id, name, email, city)
     SELECT $1, customer_id, name, email, city FROM public.customers WHERE org_id = '${DEMO_ORG}'`],
  // Step 08: the description travels with the product; its embedding is made per company by
  // `npm run embed`, so it is not copied.
  ["products", `INSERT INTO public.products (org_id, product_id, category_id, name, list_price, description)
     SELECT $1, product_id, category_id, name, list_price, description FROM public.products WHERE org_id = '${DEMO_ORG}'`],
  ["orders", `INSERT INTO public.orders (org_id, order_id, order_ref, customer_id, order_date)
     SELECT $1, order_id, order_ref, customer_id, order_date FROM public.orders WHERE org_id = '${DEMO_ORG}'`],
  ["order_items", `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, order_id, product_id, quantity, unit_price FROM public.order_items WHERE org_id = '${DEMO_ORG}'`],
];
