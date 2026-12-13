// npm run embed -- <test|live> <orgId> <set> [--embedder test|bge-m3] [--confirm]
//
// Loads one company's policy documents (policies/<set>/*.md) and embeds its product descriptions,
// into the database its tier says (the shared database, or its own dedicated one), replacing any
// earlier version of those documents. <orgId> is the company id from the sign-in database (D1 table
// "organization", column "id"); <set> is harbor or summit.
//
// The embedder defaults to bge-m3 (Workers AI REST API, token in .env.ai), the model the Worker
// uses for questions: passages and questions must come from the same model. --embedder test is
// for the test branch only. Everything is embedded first, then written in ONE transaction per
// database, as the branch owner after the branch identity check. Live changes need --confirm.

import pg from "pg";
import { DELETE_PASSAGES_SQL, INSERT_PASSAGES_SQL, UPSERT_DOCUMENT_SQL } from "../src/db/policies.ts";
import { testEmbedder } from "../src/search/test-embedder.ts";
import { isEmbedderId, toPgVector, type Embedder } from "../src/search/vectors.ts";
import { loadPolicySet } from "./policy-sets.ts";
import { isTarget, safeMessage, tenantDatabases, verifyBranch, type TenantDatabase } from "./targets.ts";
import { restEmbedder } from "./workers-ai-rest.ts";

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
// Recorded as policy_documents.updated_by, so the audit trail shows the script loaded it.
const LOADED_BY = "npm-run-embed";

const PRODUCTS_SQL = "SELECT product_id, description FROM public.products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id";
const UPDATE_PRODUCT_EMBEDDINGS_SQL = `UPDATE public.products AS p
SET description_embedding = t.embedding::vector, description_embedding_model = $2
FROM unnest($3::int[], $4::text[]) AS t (product_id, embedding)
WHERE p.org_id = $1 AND p.product_id = t.product_id`;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function withOwner<T>(target: "test" | "live", database: TenantDatabase, orgId: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: database.connectionString, connectionTimeoutMillis: 15_000 });
  client.on("error", (error: Error & { code?: string }) => console.error(`connection error: ${error.code ?? error.name}`));
  await client.connect();
  try {
    const timelineHint = await verifyBranch(client, target);
    console.log(`target: ${target}  database: ${database.label}  endpoint: ${database.endpointHint}  timeline: ${timelineHint}`);
    await client.query("BEGIN");
    // The owner bypasses row-level security on Neon, so every statement also names the company;
    // setting it here too keeps the transaction shaped like the Worker's.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const [targetArg, orgId, set] = process.argv.slice(2);
  if (!isTarget(targetArg) || targetArg === "dev" || orgId === undefined || set === undefined) {
    throw new Error("Usage: node scripts/embed.ts <test|live> <orgId> <set> [--embedder test|bge-m3] [--confirm]");
  }
  const target = targetArg;
  if (!SAFE_ID.test(orgId)) throw new Error("The company id must be letters, digits, _ or - (from D1 organization.id).");
  if (target === "live" && !process.argv.includes("--confirm")) throw new Error("Refusing to change the live branch without --confirm.");
  const embedderName = option("--embedder") ?? "bge-m3";
  if (!isEmbedderId(embedderName)) throw new Error("--embedder must be test or bge-m3");
  if (target === "live" && embedderName !== "bge-m3") throw new Error("The live branch only takes bge-m3 vectors: the Worker embeds questions with bge-m3.");
  const embedder: Embedder = embedderName === "test" ? testEmbedder : restEmbedder();

  const documents = loadPolicySet(set);
  const [shared, enterprise] = tenantDatabases(target);
  if (shared === undefined || enterprise === undefined) throw new Error("Both tenant databases must be configured.");
  // The shared database's tenants table decides where the company's data lives.
  const tier = await withOwner(target, shared, orgId, async (client) =>
    (await client.query<{ tier: string }>("SELECT tier FROM public.tenants WHERE org_id = $1", [orgId])).rows[0]?.tier ?? "shared",
  );
  const database = tier === "dedicated" ? enterprise : shared;
  console.log(`company tier: ${tier}`);

  const products = await withOwner(target, database, orgId, async (client) =>
    (await client.query<{ product_id: number; description: string }>(PRODUCTS_SQL, [orgId])).rows,
  );
  if (products.length === 0) throw new Error("This company has no products in its database: run seed first (npm run seed:live).");

  // Embed everything before the write transaction opens.
  const passageTexts = documents.flatMap((doc) => doc.passages.map((p) => p.content));
  const passageVectors = await embedder.embed(passageTexts);
  const productVectors = await embedder.embed(products.map((p) => p.description));
  console.log(`embedded ${passageTexts.length} passage(s) and ${products.length} product description(s) with ${embedder.id}`);

  await withOwner(target, database, orgId, async (client) => {
    let offset = 0;
    for (const doc of documents) {
      const vectors = passageVectors.slice(offset, offset + doc.passages.length);
      offset += doc.passages.length;
      await client.query(DELETE_PASSAGES_SQL, [orgId, doc.documentId]);
      const version = (await client.query<{ version: number }>(UPSERT_DOCUMENT_SQL, [orgId, doc.documentId, doc.title, doc.passages.length, LOADED_BY])).rows[0]?.version;
      await client.query(INSERT_PASSAGES_SQL, [
        orgId,
        doc.documentId,
        doc.passages.map((p) => p.line),
        doc.passages.map((p) => p.content),
        vectors.map(toPgVector),
        embedder.id,
      ]);
      console.log(`  ${doc.documentId}: ${doc.passages.length} passage(s), version ${version}`);
    }
    const updated = await client.query(UPDATE_PRODUCT_EMBEDDINGS_SQL, [
      orgId,
      embedder.id,
      products.map((p) => p.product_id),
      productVectors.map(toPgVector),
    ]);
    console.log(`  products: ${updated.rowCount} description embedding(s)`);
  });
  console.log(`Done: policy set "${set}" loaded for the company (${tier} tier).`);
}

main().catch((error: unknown) => {
  console.error(`embed: ${safeMessage(error)}`);
  process.exitCode = 1;
});
