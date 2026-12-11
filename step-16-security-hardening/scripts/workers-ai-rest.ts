// bge-m3 from Node.js, through the Workers AI REST API: what `npm run embed` and
// `npm run eval:retrieval` use on your machine. The Worker itself uses the AI binding instead.
//
// The token and account id come from the git-ignored file .env.ai:
//   WORKERS_AI_ACCOUNT_ID=...   your Cloudflare account id
//   WORKERS_AI_API_TOKEN=...    a token with Workers AI Read and Workers AI Edit only
// Not CLOUDFLARE_API_TOKEN: cf and Wrangler would pick that name up and use it for deploys too.
// Neither value is ever printed.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkVectors, type Embedder } from "../src/search/vectors.ts";

const FILE = join(import.meta.dirname, "..", ".env.ai");
const MODEL = "@cf/baai/bge-m3";
const BATCH = 32;

function readAiValue(key: string): string {
  if (!existsSync(FILE)) throw new Error(".env.ai is missing: create it from .dev.vars.example (WORKERS_AI_ACCOUNT_ID, WORKERS_AI_API_TOKEN).");
  const line = readFileSync(FILE, "utf8").split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
  const value = line?.slice(key.length + 1).trim();
  if (!value || value.startsWith("PASTE_")) throw new Error(`.env.ai has no ${key}.`);
  return value;
}

export function restEmbedder(): Embedder {
  const accountId = readAiValue("WORKERS_AI_ACCOUNT_ID");
  const token = readAiValue("WORKERS_AI_API_TOKEN");
  if (!/^[0-9a-f]{32}$/.test(accountId)) throw new Error("WORKERS_AI_ACCOUNT_ID in .env.ai is not a 32-character account id.");
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODEL}`;
  return {
    id: "bge-m3",
    async embed(texts) {
      const vectors: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const response = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: batch }),
          signal: AbortSignal.timeout(30_000),
        });
        // Report the status only: the body of an error can echo request details.
        if (!response.ok) throw new Error(`Workers AI answered HTTP ${response.status} (check the token's Workers AI permissions and the daily allowance).`);
        const body = (await response.json()) as { success?: boolean; result?: { data?: unknown } };
        if (body.success !== true) throw new Error("Workers AI reported a failure.");
        vectors.push(...checkVectors(body.result?.data, batch.length));
      }
      return vectors;
    },
  };
}
