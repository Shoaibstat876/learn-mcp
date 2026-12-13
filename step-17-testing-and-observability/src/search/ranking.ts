// The threshold and the abstain rule (book lesson 19.15), shared by the tools and the eval.
//
// A search returns at most TOP_K passages, and only those at or above the threshold. When none
// is close enough it ABSTAINS: it returns nothing, so the model says the policies don't cover the
// question instead of presenting the nearest wrong rule as an answer.

import { cosineSimilarity, type EmbedderId } from "./vectors.ts";

export const TOP_K = 3;

/**
 * The lowest similarity (1 - cosine distance) a result must reach, per embedder and per search.
 * Similarity scales differ by model, so each embedder has its own numbers. The bge-m3 values are
 * chosen with `npm run eval:retrieval` (see NOTES.md); the test embedder's with the CI eval.
 */
export const THRESHOLDS: Record<EmbedderId, { readonly policy: number; readonly product: number }> = {
  // policy 0.55: measured 2026-12-07 with bge-m3 on evals/retrieval.json, the only value with
  // 10/10 found and 2/2 abstentions (weakest right answer 0.588, strongest off-topic 0.532).
  // product 0.6: measured the same day on seven product questions. Right answers scored 0.621 to
  // 0.805; an off-topic need (0.532) and bare size codes such as "3kg" (0.524 to 0.565) fell below.
  "bge-m3": { policy: 0.55, product: 0.6 },
  test: { policy: 0.25, product: 0.15 },
};

/**
 * The code-like terms in a request: words that contain a digit, such as "3kg", "500ml", "1L" or
 * "24-pack". These are what search by words is for; a request with none is searched by meaning
 * only. Lower-cased, at most five, each at most 24 characters.
 */
export function codeTerms(text: string): string[] {
  const terms = text
    .toLowerCase()
    .split(/[^a-z0-9.-]+/)
    .map((t) => t.replace(/^[.-]+|[.-]+$/g, ""))
    .filter((t) => /\d/.test(t) && t.length <= 24);
  return [...new Set(terms)].slice(0, 5);
}

export interface Scored<T> {
  readonly item: T;
  readonly similarity: number;
}

export interface Ranked<T> {
  readonly results: Scored<T>[];
  readonly abstained: boolean;
  /** The best similarity seen, even when it was below the threshold (for the message and tuning). */
  readonly best: number | null;
}

/** Applies the threshold to results already sorted best first (as SQL returns them). */
export function applyThreshold<T>(sorted: readonly Scored<T>[], threshold: number, k: number = TOP_K): Ranked<T> {
  const best = sorted[0]?.similarity ?? null;
  const results = sorted.filter((r) => r.similarity >= threshold).slice(0, k);
  return { results, abstained: results.length === 0, best };
}

/**
 * Ranks in memory exactly as the SQL does (cosine, best first, ties by key), then applies the
 * threshold. The eval uses it; a test checks Postgres returns the same order.
 */
export function rankInMemory<T extends { embedding: readonly number[]; key: string }>(
  question: readonly number[],
  candidates: readonly T[],
  threshold: number,
  k: number = TOP_K,
): Ranked<T> {
  const scored = candidates
    .map((item) => ({ item, similarity: cosineSimilarity(question, item.embedding) }))
    .sort((a, b) => b.similarity - a.similarity || a.item.key.localeCompare(b.item.key));
  return applyThreshold(scored, threshold, k);
}
