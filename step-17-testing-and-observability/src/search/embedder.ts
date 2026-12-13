import { env } from "cloudflare:workers";
import { testEmbedder } from "./test-embedder.ts";
import { checkVectors, type Embedder } from "./vectors.ts";
import { safeCode } from "../security/safe-log";

// The Worker's embedder (step 08): @cf/baai/bge-m3 through the AI binding, or the deterministic
// test embedder when EMBEDDER is "test" (only the tests set that). Every vector is checked for
// 1,024 numbers before anything uses it.

export const BGE_M3 = "@cf/baai/bge-m3";
// Texts per Workers AI call: small batches keep one call well inside the model's limits.
const BATCH = 32;

const workersAiEmbedder: Embedder = {
  id: "bge-m3",
  async embed(texts) {
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const batch = texts.slice(i, i + BATCH);
      const output = await env.AI.run(BGE_M3, { text: [...batch] });
      // Embedding a list of texts returns { shape, data }; anything else is a failure.
      const data = "data" in output ? output.data : undefined;
      vectors.push(...checkVectors(data, batch.length));
    }
    return vectors;
  },
};

export function workerEmbedder(): Embedder {
  // String(): `cf workers types` types the var as its configured value, "bge-m3".
  return String(env.EMBEDDER) === "test" ? testEmbedder : workersAiEmbedder;
}

/**
 * The tool result when the model cannot embed just now (daily free allowance used up, or an
 * outage). It is recoverable and names no internals.
 */
export function embeddingUnavailable(error: unknown) {
  console.error("embedding failed", { code: safeCode(error) });
  return {
    content: [{ type: "text" as const, text: "The search model could not answer just now. Try the same request again later." }],
    isError: true,
  };
}
