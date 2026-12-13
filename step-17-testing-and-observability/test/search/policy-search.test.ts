import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import harborCredit from "../../policies/harbor/credit-terms.md?raw";
import harborDiscounts from "../../policies/harbor/discounts.md?raw";
import harborReturns from "../../policies/harbor/returns.md?raw";
import summitCredit from "../../policies/summit/credit-terms.md?raw";
import summitDiscounts from "../../policies/summit/discounts.md?raw";
import summitReturns from "../../policies/summit/returns.md?raw";
import { DELETE_PASSAGES_SQL, INSERT_PASSAGES_SQL, SEARCH_POLICY_SQL, UPSERT_DOCUMENT_SQL } from "../../src/db/policies";
import { forTenant } from "../../src/db/tenant-db";
import { splitDocument } from "../../src/search/passages";
import { rankInMemory, THRESHOLDS, TOP_K } from "../../src/search/ranking";
import { testEmbed } from "../../src/search/test-embedder";
import { toPgVector } from "../../src/search/vectors";
import type { Tenant } from "../../src/tenant";
import { connectNewUser, registerClient, type SignedInUser } from "../auth-helpers";
import { callTool, confirmTool, useToken, type McpResponse, type ToolResult } from "../mcp";
// Step 16: approving, replacing, overwriting, importing and removing now need the typed word (confirmTool).
import { seedCompany, seedDedicatedCompany, withRawConnector, withWriteClient, type TestDatabase } from "../sales-helpers";

// Search by meaning against real Postgres (step 08): the step-17-test branch, both tenant
// databases, the connector role through the HYPERDRIVE bindings, and the deterministic test
// embedder (EMBEDDER=test in vitest.config.ts, so no Workers AI call is ever made).
//
// SHARED   (Harbor's policies) on the shared tables with row-level security;
// DEDICATED (Summit's policies) in its own database, on the enterprise tier.
// Both are asked the same questions; each must get only its own company's passages.

const POLICIES = {
  harbor: { "credit-terms": harborCredit, discounts: harborDiscounts, returns: harborReturns },
  summit: { "credit-terms": summitCredit, discounts: summitDiscounts, returns: summitReturns },
} as const;
// Text that exists only in one company's policies.
const HARBOR_ONLY = ["sales manager", "5,000 USD", "45 days"] as const;
const SUMMIT_ONLY = ["regional director", "2,000 EUR", "free delivery"] as const;

let clientId: string;
let shared: SignedInUser;
let dedicated: SignedInUser;
let empty: SignedInUser;
let member: SignedInUser;

afterEach(() => useToken(undefined));

async function as<T>(user: SignedInUser, work: () => Promise<T>): Promise<T> {
  useToken(user.accessToken);
  try {
    return await work();
  } finally {
    useToken(undefined);
  }
}

/** Loads a policy set for a company as the owner, exactly as `npm run embed -- test ... --embedder test` does. */
async function loadPolicies(orgId: string, set: keyof typeof POLICIES, database: TestDatabase): Promise<void> {
  await withWriteClient(async (client) => {
    for (const [documentId, text] of Object.entries(POLICIES[set])) {
      const { heading, passages } = splitDocument(text);
      await client.query(DELETE_PASSAGES_SQL, [orgId, documentId]);
      await client.query(UPSERT_DOCUMENT_SQL, [orgId, documentId, heading ?? documentId, passages.length, "test-seed"]);
      await client.query(INSERT_PASSAGES_SQL, [
        orgId,
        documentId,
        passages.map((p) => p.line),
        passages.map((p) => p.content),
        passages.map((p) => toPgVector(testEmbed(p.content))),
        "test",
      ]);
    }
    // Product descriptions, embedded the same way.
    const products = (await client.query<{ product_id: number; description: string }>(
      "SELECT product_id, description FROM public.products WHERE org_id = $1 AND description IS NOT NULL",
      [orgId],
    )).rows;
    for (const p of products) {
      await client.query(
        "UPDATE public.products SET description_embedding = $3::vector, description_embedding_model = 'test' WHERE org_id = $1 AND product_id = $2",
        [orgId, p.product_id, toPgVector(testEmbed(p.description))],
      );
    }
  }, database);
}

async function addMember(orgId: string, userId: string, role: "member" | "admin"): Promise<void> {
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

interface SearchResult {
  abstained: boolean;
  passages: { document_id: string; line: number; content: string; similarity: number }[];
  threshold: number;
  message: string;
}
const search = (user: SignedInUser, question: string) =>
  as(user, () => callTool("search_sales_policy", { question })).then((r) => r.body.result?.structuredContent as unknown as SearchResult);
const body = (response: McpResponse<ToolResult>) => JSON.stringify(response.body);

beforeAll(async () => {
  clientId = await registerClient();
  shared = await connectNewUser(clientId);
  dedicated = await connectNewUser(clientId);
  empty = await connectNewUser(clientId);
  member = await connectNewUser(clientId, { chooseOrgId: shared.orgId, afterSignUp: (userId) => addMember(shared.orgId, userId, "member") });
  await seedCompany(shared.orgId);
  await seedDedicatedCompany(dedicated.orgId);
  await seedCompany(empty.orgId);
  await loadPolicies(shared.orgId, "harbor", "shared");
  await loadPolicies(dedicated.orgId, "summit", "enterprise");
});

describe("search_sales_policy: cites its own company's rule, or abstains", () => {
  it("the same question gets each company's own rule, cited by document and line", async () => {
    const question = "Can I give a 15% discount to a new customer?";
    const h = await search(shared, question);
    const s = await search(dedicated, question);
    expect(h.abstained).toBe(false);
    expect(s.abstained).toBe(false);
    expect(h.passages.some((p) => p.document_id === "discounts" && p.line === 5 && p.content.includes("at most 10% off"))).toBe(true);
    expect(s.passages.some((p) => p.document_id === "discounts" && p.line === 5 && p.content.includes("no discount on their first order"))).toBe(true);
    for (const p of [...h.passages, ...s.passages]) {
      expect(p.similarity).toBeGreaterThanOrEqual(THRESHOLDS.test.policy);
      expect(p.line).toBeGreaterThanOrEqual(1);
    }
    expect(h.passages.length).toBeLessThanOrEqual(TOP_K);
  });

  it("a question the policies don't cover abstains: no passages, and a message to say so", async () => {
    const result = await as(shared, () => callTool("search_sales_policy", { question: "What is the dress code for the warehouse team?" }));
    const structured = result.body.result?.structuredContent as unknown as SearchResult;
    expect(structured.abstained).toBe(true);
    expect(structured.passages).toEqual([]);
    expect(structured.message).toMatch(/do not cover this question/);
    expect(body(result)).toContain("ABSTAINED");
  });

  it("a company with no documents abstains and says it has none", async () => {
    const result = await search(empty, "Can I give a 15% discount to a new customer?");
    expect(result.abstained).toBe(true);
    expect(result.message).toMatch(/no policy documents yet/);
  });

  it("Postgres ranks the passages exactly as the in-memory eval does (same order, same similarity)", async () => {
    const question = "How long do trade customers have to pay an invoice?";
    const vector = testEmbed(question);
    const tenant: Tenant = { userId: shared.userId, orgId: shared.orgId, role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: "test" };
    const sqlRows = await forTenant(tenant, "read", async (db) =>
      (await db.query<{ document_id: string; line: number; similarity: number }>(SEARCH_POLICY_SQL, [shared.orgId, toPgVector(vector), "test", TOP_K])).rows,
    );
    const candidates = Object.entries(POLICIES.harbor).flatMap(([documentId, text]) =>
      splitDocument(text).passages.map((p) => ({ key: `${documentId}:${String(p.line).padStart(4, "0")}`, embedding: testEmbed(p.content) })),
    );
    const memory = rankInMemory(vector, candidates, -1, TOP_K).results;
    expect(sqlRows.map((r) => `${r.document_id}:${String(r.line).padStart(4, "0")}`)).toEqual(memory.map((m) => m.item.key));
    sqlRows.forEach((row, i) => expect(Number(row.similarity)).toBeCloseTo(memory[i]?.similarity ?? 0, 5));
  });
});

describe("tenant isolation: one company's search never returns another company's passage", () => {
  const questions = [
    "Can I give a 15% discount to a new customer?",
    "Who approves a bigger discount?",
    "What is the credit limit per customer?",
    "When is an account put on hold or sent to collections?",
    "sales manager regional director free delivery 5,000 USD 2,000 EUR 45 days",
  ];

  it("across the shared and the dedicated tier, in both directions, for every question", async () => {
    for (const question of questions) {
      const fromShared = JSON.stringify(await search(shared, question));
      const fromDedicated = JSON.stringify(await search(dedicated, question));
      expect({ question, leaks: SUMMIT_ONLY.filter((m) => fromShared.includes(m)) }).toEqual({ question, leaks: [] });
      expect({ question, leaks: HARBOR_ONLY.filter((m) => fromDedicated.includes(m)) }).toEqual({ question, leaks: [] });
    }
  }, 120_000);

  it("as the connector with the company set, a query with NO org_id filter still sees only that company's passages", async () => {
    // Shared database: Harbor's passages, plus the other test files' companies, never shown to it.
    const counts = await withRawConnector(async (client) => {
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [shared.orgId]);
      const rows = (await client.query<{ org_id: string; n: number }>("SELECT org_id, count(*)::int AS n FROM public.policy_passages GROUP BY org_id")).rows;
      await client.query("ROLLBACK");
      return rows;
    });
    expect(counts).toEqual([{ org_id: shared.orgId, n: 15 }]);
  });

  it("with no company set, the connector sees no passages and no documents at all (fails closed)", async () => {
    for (const database of ["shared", "enterprise"] as const) {
      const n = await withRawConnector(async (client) =>
        Number((await client.query<{ n: string }>("SELECT (SELECT count(*) FROM public.policy_passages) + (SELECT count(*) FROM public.policy_documents) AS n")).rows[0]?.n),
      database);
      expect({ database, n }).toEqual({ database, n: 0 });
    }
  });

  it("the dedicated company's passages are only in its own database, never in the shared one", async () => {
    const inShared = await withWriteClient(async (c) => Number((await c.query<{ n: string }>("SELECT count(*) AS n FROM public.policy_passages WHERE org_id = $1", [dedicated.orgId])).rows[0]?.n));
    const inOwn = await withWriteClient(async (c) => Number((await c.query<{ n: string }>("SELECT count(*) AS n FROM public.policy_passages WHERE org_id = $1", [dedicated.orgId])).rows[0]?.n), "enterprise");
    expect({ inShared, inOwn }).toEqual({ inShared: 0, inOwn: 15 });
  });

  it("the connector cannot write a passage for another company (WITH CHECK)", async () => {
    await expect(
      withRawConnector(async (client) => {
        await client.query("BEGIN");
        try {
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [shared.orgId]);
          await client.query(INSERT_PASSAGES_SQL, [dedicated.orgId, "discounts", [99], ["planted rule"], [toPgVector(testEmbed("planted rule"))], "test"]);
        } finally {
          await client.query("ROLLBACK");
        }
      }),
    ).rejects.toMatchObject({ code: "42501" });
  });
});

describe("find_products: the company's catalog by meaning", () => {
  it("finds the product that fits a need described in other words", async () => {
    const response = await as(shared, () => callTool("find_products", { need: "something for cleaning dirty plates and pans" }));
    const result = response.body.result?.structuredContent as { abstained: boolean; products: { name: string }[] };
    expect(result.abstained).toBe(false);
    expect(result.products[0]?.name).toBe("Dish Soap 1L");
  });

  it("abstains when nothing in the catalog fits", async () => {
    const response = await as(shared, () => callTool("find_products", { need: "something to keep vaccines cold" }));
    expect((response.body.result?.structuredContent as { abstained: boolean }).abstained).toBe(true);
  });

  it("a company whose products have no embeddings yet gets an abstain, not another company's products", async () => {
    const response = await as(empty, () => callTool("find_products", { need: "something for cleaning dirty plates and pans" }));
    expect((response.body.result?.structuredContent as { abstained: boolean; products: unknown[] })).toMatchObject({ abstained: true, products: [] });
  });
});

describe("find_products: sizes and codes by words, beside meaning", () => {
  interface Found { abstained: boolean; products: { name: string; match: "words" | "meaning"; similarity: number | null }[] }
  const find = (user: SignedInUser, need: string) =>
    as(user, () => callTool("find_products", { need })).then((r) => r.body.result?.structuredContent as unknown as Found);

  // A product with a size no other company sells, in a different company of each tier.
  beforeAll(async () => {
    const addProduct = (orgId: string, name: string, database: TestDatabase) =>
      withWriteClient((client) => client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, list_price, description)
         SELECT $1, (SELECT coalesce(max(product_id), 0) + 1 FROM public.products WHERE org_id = $1), min(category_id), $2, 4.50,
                'A chilled drink in a can.'
         FROM public.categories WHERE org_id = $1`,
        [orgId, name],
      ), database);
    await addProduct(dedicated.orgId, "Cold Brew 330ml", "enterprise");
    await addProduct(empty.orgId, "Oat Milk 330ml", "shared");
  });

  it("an exact size finds the product by its name, first, even where meaning misses", async () => {
    for (const [need, name] of [["3kg", "Laundry Powder 3kg"], ["500ml", "Hand Wash 500ml"], ["24-pack", "Salted Crackers 24-pack"]] as const) {
      const result = await find(shared, need);
      expect(result.abstained).toBe(false);
      expect(result.products[0]).toMatchObject({ name, match: "words" });
    }
  });

  it("a size inside a sentence still finds the product; a need in plain words is still matched by meaning", async () => {
    const sentence = await find(shared, "Do you have the 100g matcha in stock?");
    expect(sentence.products[0]).toMatchObject({ name: "Matcha Powder 100g", match: "words" });
    const plain = await find(shared, "something for cleaning dirty plates and pans");
    expect(plain.products[0]).toMatchObject({ name: "Dish Soap 1L", match: "meaning" });
    expect(plain.products.every((p) => p.match === "meaning" && typeof p.similarity === "number")).toBe(true);
  });

  it("a size no product has abstains, with no products", async () => {
    // "2kg": no name holds it, and the test embedder scores it far below its threshold (0.019).
    expect(await find(shared, "2kg")).toMatchObject({ abstained: true, products: [] });
  });

  it("search by words never crosses companies: each company finds only its own 330ml product, across both tiers", async () => {
    expect(await find(shared, "330ml")).toMatchObject({ abstained: true, products: [] });
    expect((await find(dedicated, "330ml")).products.map((p) => p.name)).toEqual(["Cold Brew 330ml"]);
    expect((await find(empty, "330ml")).products.map((p) => p.name)).toEqual(["Oat Milk 330ml"]);
  });
});

describe("add_policy_document (admins only)", () => {
  const delivery = "# Delivery rules\n\n1. Orders placed before noon ship the same working day.\n2. Deliveries outside the city cost a flat 8 USD.\n";

  it("a member is refused with a clear 403, and nothing is stored", async () => {
    const response = await as(member, () => callTool("add_policy_document", { document_id: "delivery-rules", title: "Delivery rules", text: delivery }));
    expect(response.body.result?.isError).toBe(true);
    expect(body(response)).toContain("403 Forbidden");
    const n = await withWriteClient(async (c) => Number((await c.query<{ n: string }>("SELECT count(*) AS n FROM public.policy_documents WHERE org_id = $1 AND document_id = 'delivery-rules'", [shared.orgId])).rows[0]?.n));
    expect(n).toBe(0);
  });

  it("an admin adds a document, and search cites its new rule by line", async () => {
    const response = await as(shared, () => callTool("add_policy_document", { document_id: "delivery-rules", title: "Delivery rules", text: delivery }));
    expect(response.body.result?.structuredContent).toEqual({ document_id: "delivery-rules", title: "Delivery rules", version: 1, passages: 2, replaced: false });
    const found = await search(shared, "Do orders placed before noon ship the same day?");
    expect(found.passages[0]).toMatchObject({ document_id: "delivery-rules", line: 3 });
  });

  it("adding it again replaces the previous version in one go: old rules gone, version 2", async () => {
    const v2 = "# Delivery rules\n\n1. Orders placed before 3 pm ship the same working day.\n";
    const response = await as(shared, () => confirmTool("add_policy_document", { document_id: "delivery-rules", title: "Delivery rules", text: v2 }, "delivery-rules"));
    expect(response.asked).toBe(true);
    expect(response.body.result?.structuredContent).toMatchObject({ version: 2, passages: 1, replaced: true });
    const lines = await withWriteClient(async (c) =>
      (await c.query<{ content: string }>("SELECT content FROM public.policy_passages WHERE org_id = $1 AND document_id = 'delivery-rules' ORDER BY line", [shared.orgId])).rows.map((r) => r.content),
    );
    expect(lines).toEqual(["1. Orders placed before 3 pm ship the same working day."]);
    // The other company never sees it.
    expect(JSON.stringify(await search(dedicated, "Orders placed before 3 pm ship the same working day"))).not.toContain("3 pm");
  });

  it("the dedicated company's admin adds to its own database only", async () => {
    await as(dedicated, () => confirmTool("add_policy_document", { document_id: "delivery-rules", title: "Summit delivery", text: "1. Summit delivers on Saturdays only.\n" }, "delivery-rules"));
    const own = await withWriteClient(async (c) => Number((await c.query<{ n: string }>("SELECT count(*) AS n FROM public.policy_passages WHERE org_id = $1 AND document_id = 'delivery-rules'", [dedicated.orgId])).rows[0]?.n), "enterprise");
    const sharedDb = await withWriteClient(async (c) => Number((await c.query<{ n: string }>("SELECT count(*) AS n FROM public.policy_passages WHERE org_id = $1", [dedicated.orgId])).rows[0]?.n));
    expect({ own, sharedDb }).toEqual({ own: 1, sharedDb: 0 });
  });

  it("documents that are too large, empty or badly named get a clear, recoverable error", async () => {
    const tooMany = Array.from({ length: 61 }, (_, i) => `${i + 1}. rule ${i + 1}`).join("\n");
    const many = await as(shared, () => callTool("add_policy_document", { document_id: "too-many", title: "Too many", text: tooMany }));
    expect(many.body.result?.isError).toBe(true);
    expect(body(many)).toContain("limit is 60");
    const blank = await as(shared, () => callTool("add_policy_document", { document_id: "blank", title: "Blank", text: "# Only a heading\n" }));
    expect(body(blank)).toContain("has no rules");
    const huge = await as(shared, () => callTool("add_policy_document", { document_id: "huge", title: "Huge", text: "x".repeat(20_001) }));
    expect(huge.body.error !== undefined || huge.body.result?.isError === true).toBe(true);
    const slug = await as(shared, () => callTool("add_policy_document", { document_id: "Bad Name!", title: "Bad", text: "1. rule" }));
    expect(slug.body.error !== undefined || slug.body.result?.isError === true).toBe(true);
  });
});
