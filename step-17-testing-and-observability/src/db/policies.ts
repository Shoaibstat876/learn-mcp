// SQL for search by meaning (migration 0008). Like every query in src/db, each one names
// org_id = $1 (or writes $1 as org_id) even though row-level security already filters by
// company: test/query-check.test.ts holds them to that rule.
//
// $2 is the question's embedding in pgvector's text form ('[0.1,...]'), cast with ::vector.
// `<=>` is cosine distance (smaller is closer); 1 - distance is the similarity the tools report.
// Only vectors made by the same embedder ($3) are compared.

/** The nearest passages of the caller's company, best first; the caller applies the threshold. */
export const SEARCH_POLICY_SQL = `SELECT p.document_id, d.title, p.line, p.content,
       1 - (p.embedding <=> $2::vector) AS similarity
FROM public.policy_passages AS p
JOIN public.policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
WHERE p.org_id = $1 AND p.embedding_model = $3
ORDER BY p.embedding <=> $2::vector, p.document_id, p.line
LIMIT $4`;

/** How many passages the caller's company has, to tell "no documents yet" from "not covered". */
export const COUNT_PASSAGES_SQL = "SELECT count(*)::int AS n FROM public.policy_passages WHERE org_id = $1 AND embedding_model = $2";

/** The caller's products nearest a description, best first. */
export const FIND_PRODUCTS_SQL = `SELECT p.product_id, p.name, c.name AS category, p.list_price::text AS list_price, p.description,
       1 - (p.description_embedding <=> $2::vector) AS similarity
FROM public.products AS p
JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = $1 AND p.description_embedding_model = $3
ORDER BY p.description_embedding <=> $2::vector, p.product_id
LIMIT $4`;

/**
 * The caller's products whose NAME holds every code term in $2 (e.g. '3kg', '500ml', '24-pack'):
 * search by words, for the sizes and codes an embedding misses (see NOTES.md). The 'simple'
 * configuration keeps terms as typed (no stemming, no stop words); $2 is bound, never spliced.
 */
export const FIND_PRODUCTS_BY_WORDS_SQL = `SELECT p.product_id, p.name, c.name AS category, p.list_price::text AS list_price, coalesce(p.description, '') AS description
FROM public.products AS p
JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = $1 AND to_tsvector('simple', p.name) @@ plainto_tsquery('simple', $2)
ORDER BY p.product_id
LIMIT $3`;

// ---- add_policy_document: replace one document in ONE transaction -----------------------------

/** 1. Drop the document's old passages (none for a new document). */
/**
 * Step 16: locks a company's document row if it exists, inside the write transaction, so whether
 * the write REPLACES a document (and so needs a confirmation) can't change before it commits.
 */
export const LOCK_DOCUMENT_SQL = "SELECT version FROM public.policy_documents WHERE org_id = $1 AND document_id = $2 FOR UPDATE";

/** Step 16: the version of this document the company has now, if any (the read before asking to confirm). */
export const DOCUMENT_EXISTS_SQL = "SELECT version FROM public.policy_documents WHERE org_id = $1 AND document_id = $2";

export const DELETE_PASSAGES_SQL = "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2";

/** 2. Create the document, or bump its version. Returns the new version and whether it existed. */
export const UPSERT_DOCUMENT_SQL = `INSERT INTO public.policy_documents (org_id, document_id, title, version, passage_count, updated_by)
VALUES ($1, $2, $3, 1, $4, $5)
ON CONFLICT (org_id, document_id) DO UPDATE SET
  title         = EXCLUDED.title,
  version       = public.policy_documents.version + 1,
  passage_count = EXCLUDED.passage_count,
  updated_at    = now(),
  updated_by    = EXCLUDED.updated_by
WHERE public.policy_documents.org_id = $1
RETURNING version`;

/** 3. Insert the new passages: parallel arrays of line, content and vector text. */
export const INSERT_PASSAGES_SQL = `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
SELECT $1, $2, t.line, t.content, t.embedding::vector, $6
FROM unnest($3::int[], $4::text[], $5::text[]) AS t (line, content, embedding)`;
