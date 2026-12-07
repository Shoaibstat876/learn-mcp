-- 0008: search by meaning with pgvector (step 08, book lessons 19.13 to 19.16).
-- Applied to EVERY tenant database (the shared one and each dedicated one) by the step 07 runner,
-- so a dedicated-tier company's documents stay in its own database, under the same rules.
--
-- policy_documents: one row per document a company owns (discounts, returns, credit terms...).
-- policy_passages:  one row per rule, with the document and LINE it came from (the citation) and
--                   its embedding: 1,024 numbers from bge-m3, the model every search uses too.
-- products.description / description_embedding: find_products searches the catalog by meaning.
--
-- embedding_model records which embedder made each vector ('bge-m3' in production, 'test' for the
-- deterministic test embedder). Searches compare only vectors from the same model: vectors from
-- two models are not comparable, even when they have the same length.
--
-- Same guard as 0006 and 0007: the company is in every key, row-level security is ENABLED and
-- FORCED with one policy (USING and WITH CHECK on app.tenant_id), and nobody may TRUNCATE.

-- pgvector. On Neon the branch owner may create it; it lives in this database only, so the
-- runner creates it in every tenant database.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE public.policy_documents (
  org_id        text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- A short slug such as 'discounts' or 'credit-terms': what a citation names.
  document_id   text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title         text        NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
  -- Goes up by one each time an admin replaces the document.
  version       integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  passage_count integer     NOT NULL CHECK (passage_count BETWEEN 1 AND 200),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    text        NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE public.policy_passages (
  org_id          text         NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  document_id     text         NOT NULL,
  -- The line number in the document as it was written, so a person can check the source.
  line            integer      NOT NULL CHECK (line >= 1),
  content         text         NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 1000),
  -- The column type must match the model: bge-m3 returns 1,024 numbers. A vector of any other
  -- length is refused by Postgres, so a wrong model can never be stored silently.
  embedding       vector(1024) NOT NULL,
  embedding_model text         NOT NULL CHECK (embedding_model ~ '^[a-z0-9-]{1,32}$'),
  PRIMARY KEY (org_id, document_id, line),
  -- The company is part of the foreign key, so a passage can never belong to another company's document.
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- One plain sentence per product, for search by meaning. Every company's copy of the sample
-- catalog gets the same sentences (scripts/seed-sql.ts copies them with the rest of the row).
-- The embedding is filled in by `npm run embed`, per company, with the model the Worker uses.
ALTER TABLE public.products
  ADD COLUMN description                 text CHECK (length(trim(description)) BETWEEN 1 AND 300),
  ADD COLUMN description_embedding       vector(1024),
  ADD COLUMN description_embedding_model text CHECK (description_embedding_model ~ '^[a-z0-9-]{1,32}$'),
  -- A vector always says which model made it.
  ADD CHECK ((description_embedding IS NULL) = (description_embedding_model IS NULL));

UPDATE public.products AS p
SET description = d.description
FROM (VALUES
  ('Black Tea 1kg',              'Loose black tea leaves in a one-kilogram pack, for brewing strong hot tea.'),
  ('Chocolate Biscuits 12-pack', 'Twelve packets of sweet chocolate-coated biscuits, a snack for tea breaks.'),
  ('Dish Soap 1L',               'Liquid washing-up detergent in a one-litre bottle for cleaning plates, pots and pans.'),
  ('Green Tea 500g',             'Unfermented green tea leaves, a light hot drink with little caffeine.'),
  ('Hand Wash 500ml',            'Liquid hand soap in a pump bottle for washing hands at a sink.'),
  ('Instant Coffee 200g',        'Freeze-dried coffee granules that dissolve in hot water for a quick caffeinated drink.'),
  ('Laundry Powder 3kg',         'Washing powder for cleaning clothes and bed linen by machine or by hand.'),
  ('Matcha Powder 100g',         'Finely ground Japanese green tea powder, whisked into hot water or milk.'),
  ('Roasted Peanuts 1kg',        'Salted roasted peanuts in a one-kilogram bag, a savoury snack.'),
  ('Salted Crackers 24-pack',    'Twenty-four packets of crisp salted crackers for snacking or serving with cheese.'),
  ('Toothpaste 150g',            'Fluoride toothpaste in a 150-gram tube for brushing teeth.')
) AS d (name, description)
WHERE p.name = d.name;

COMMENT ON TABLE public.policy_documents IS 'A company''s policy documents. One row per document; version goes up on each replacement.';
COMMENT ON TABLE public.policy_passages  IS 'One row per rule of a policy document, with its line number (the citation) and its embedding.';
COMMENT ON COLUMN public.products.description IS 'One plain sentence about the product, searched by meaning (find_products).';

-- The same guard as 0006 and 0007: ENABLE + FORCE, one policy for all commands, no TRUNCATE.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, app_connector, CURRENT_USER', t);
  END LOOP;
END $$;

-- The connector (the Worker's only role) reads both tables, and add_policy_document replaces a
-- document: delete its passages, insert or update the document row, insert the new passages.
-- Column-level UPDATE only, so a document can never be moved to another org_id or renamed.
-- products already grants SELECT (0005), which covers the new columns; the connector never
-- writes products: embeddings are filled in by the owner's `npm run embed`.
GRANT SELECT, INSERT ON public.policy_documents TO app_connector;
GRANT UPDATE (title, version, passage_count, updated_at, updated_by) ON public.policy_documents TO app_connector;
GRANT SELECT, INSERT, DELETE ON public.policy_passages TO app_connector;
