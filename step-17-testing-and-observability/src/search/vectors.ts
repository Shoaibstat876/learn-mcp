// Embeddings, the shared rules (step 08). Plain TypeScript with no Worker imports, so the Worker,
// the Node scripts (npm run embed, npm run eval:retrieval) and the tests all use the same code.

/** bge-m3 returns 1,024 numbers per text, and the vector(1024) columns hold exactly that. */
export const EMBEDDING_DIMENSIONS = 1024;

/** The embedders this server knows. Vectors from different embedders are never compared. */
export const EMBEDDER_IDS = ["bge-m3", "test"] as const;
export type EmbedderId = (typeof EMBEDDER_IDS)[number];

export function isEmbedderId(value: unknown): value is EmbedderId {
  return typeof value === "string" && (EMBEDDER_IDS as readonly string[]).includes(value);
}

/** Turns texts into vectors. The same embedder must embed the passages and the question. */
export interface Embedder {
  readonly id: EmbedderId;
  embed(texts: readonly string[]): Promise<number[][]>;
}

/**
 * Fails loudly unless there is one vector per text and every vector has exactly 1,024 finite
 * numbers. A wrong model or a truncated response must stop the work, never be stored or searched.
 */
export function checkVectors(vectors: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(`embedder returned ${Array.isArray(vectors) ? vectors.length : "no"} vector(s) for ${expectedCount} text(s)`);
  }
  vectors.forEach((vector: unknown, index) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`vector ${index} has ${Array.isArray(vector) ? vector.length : "no"} numbers, expected ${EMBEDDING_DIMENSIONS}`);
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`vector ${index} holds a value that is not a finite number`);
    }
  });
  return vectors as number[][];
}

/** pgvector's text form, '[0.1,0.2,...]', passed as a bound parameter and cast with ::vector. */
export function toPgVector(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}

/**
 * Cosine similarity, 1 - cosine distance: what pgvector's `1 - (a <=> b)` returns. Used by the
 * retrieval eval (which ranks in memory) and to check that SQL ranks passages the same way.
 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) throw new Error("cosineSimilarity: vectors of different lengths");
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
