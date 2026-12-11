// Search by meaning, the parts that need no database and no network (step 08): splitting,
// the 1,024-dimension check, the test embedder, the threshold and abstain rule, the question set
// and the eval itself. These run in CI (npm run test:offline). The database side (row-level
// security, the SQL ranking, the tools) is in test/search/policy-search.test.ts.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadPolicySet, policySets } from "../scripts/policy-sets.ts";
import { loadQuestionSet, passageKey, prepareEval } from "../scripts/retrieval-eval.ts";
import { DocumentError, MAX_PASSAGES, splitDocument } from "../src/search/passages.ts";
import { applyThreshold, codeTerms, rankInMemory, THRESHOLDS } from "../src/search/ranking.ts";
import { testEmbed, testEmbedder } from "../src/search/test-embedder.ts";
import { checkVectors, cosineSimilarity, EMBEDDING_DIMENSIONS, toPgVector } from "../src/search/vectors.ts";

// ---- splitting ---------------------------------------------------------------------------------

test("one passage per rule, cited by its real line number; headings and blank lines are not passages", () => {
  const doc = splitDocument("# Returns\n\n1. Unopened items within 30 days.\r\n   \n2. Opened items only if faulty.\n");
  assert.equal(doc.heading, "Returns");
  assert.deepEqual(doc.passages, [
    { line: 3, content: "1. Unopened items within 30 days." },
    { line: 5, content: "2. Opened items only if faulty." },
  ]);
});

test("documents that are empty, too long or have too many rules are refused with a clear message", () => {
  assert.throws(() => splitDocument("# Only a heading\n\n"), DocumentError);
  assert.throws(() => splitDocument("x".repeat(20_001)), /limit is 20000/);
  assert.throws(() => splitDocument(`${"y".repeat(1_001)}\n`), /Line 1 has 1001 characters/);
  assert.throws(() => splitDocument(Array.from({ length: MAX_PASSAGES + 1 }, (_, i) => `${i}. rule`).join("\n")), /limit is 60/);
});

test("the sample policy sets load, and the two companies' discount limits differ", () => {
  assert.deepEqual(policySets(), ["harbor", "summit"]);
  for (const set of policySets()) {
    const docs = loadPolicySet(set);
    assert.deepEqual(docs.map((d) => d.documentId), ["credit-terms", "discounts", "returns"]);
    for (const doc of docs) assert.equal(doc.passages.length, 5, `${set}/${doc.documentId}`);
  }
  const firstRule = (set: string) => loadPolicySet(set).find((d) => d.documentId === "discounts")?.passages[0]?.content;
  assert.match(firstRule("harbor") ?? "", /up to 15%/);
  assert.match(firstRule("summit") ?? "", /up to 10%/);
});

// ---- vectors -----------------------------------------------------------------------------------

test("every vector must have exactly 1,024 finite numbers, one per text", () => {
  const good = Array.from({ length: 2 }, () => new Array<number>(EMBEDDING_DIMENSIONS).fill(0.5));
  assert.equal(checkVectors(good, 2), good);
  assert.throws(() => checkVectors(good, 3), /2 vector\(s\) for 3 text/);
  assert.throws(() => checkVectors([new Array<number>(768).fill(0)], 1), /768 numbers, expected 1024/);
  assert.throws(() => checkVectors([[...new Array<number>(1023).fill(0), Number.NaN]], 1), /not a finite number/);
  assert.throws(() => checkVectors(undefined, 1), /no vector/);
});

test("pgvector text form and cosine similarity", () => {
  assert.equal(toPgVector([1, -0.5, 0]), "[1,-0.5,0]");
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1);
  assert.equal(cosineSimilarity([0, 0], [1, 0]), 0);
});

test("the test embedder is deterministic, unit length, 1,024 numbers, and puts shared words close", async () => {
  const [a, b] = await testEmbedder.embed(["Opened items are replaced", "Opened items are replaced"]);
  assert.deepEqual(a, b);
  checkVectors([a], 1);
  assert.ok(Math.abs(Math.sqrt((a as number[]).reduce((s, x) => s + x * x, 0)) - 1) < 1e-9);
  const near = cosineSimilarity(testEmbed("refund for opened items"), testEmbed("Opened items are refunded"));
  const far = cosineSimilarity(testEmbed("refund for opened items"), testEmbed("credit limit for trade customers"));
  assert.ok(near > far, `${near} should be above ${far}`);
  // No usable words still gives a valid vector, never all zeros (cosine would be undefined).
  checkVectors([testEmbed("?? !!")], 1);
});

// ---- threshold and abstain ---------------------------------------------------------------------

test("results below the threshold are dropped; nothing close enough means abstain", () => {
  const sorted = [0.9, 0.6, 0.4, 0.3].map((similarity, i) => ({ item: i, similarity }));
  assert.deepEqual(applyThreshold(sorted, 0.5), { results: sorted.slice(0, 2), abstained: false, best: 0.9 });
  assert.deepEqual(applyThreshold(sorted, 0.95), { results: [], abstained: true, best: 0.9 });
  assert.deepEqual(applyThreshold([], 0.5), { results: [], abstained: true, best: null });
  assert.equal(applyThreshold(sorted, 0).results.length, 3, "never more than three");
});

test("in-memory ranking breaks ties by document and line, like the SQL ORDER BY", () => {
  const v = [1, 0];
  const ranked = rankInMemory(v, [
    { key: passageKey("returns", 3), embedding: [1, 0] },
    { key: passageKey("discounts", 10), embedding: [1, 0] },
    { key: passageKey("discounts", 4), embedding: [1, 0] },
  ], 0.5);
  assert.deepEqual(ranked.results.map((r) => r.item.key), ["discounts:0004", "discounts:0010", "returns:0003"]);
});

test("every embedder has a threshold between 0 and 1", () => {
  for (const [id, t] of Object.entries(THRESHOLDS)) {
    for (const value of [t.policy, t.product]) assert.ok(value > 0 && value < 1, `${id}: ${value}`);
  }
});

test("code terms: words with a digit, lower-cased, deduplicated, at most five; plain needs have none", () => {
  assert.deepEqual(codeTerms("Do you have the 500ML hand wash, or the 3kg laundry powder?"), ["500ml", "3kg"]);
  assert.deepEqual(codeTerms("chocolate biscuits 12-pack."), ["12-pack"]);
  assert.deepEqual(codeTerms("something to clean greasy pans"), []);
  assert.deepEqual(codeTerms("1kg 1KG 2 3 4 5 6"), ["1kg", "2", "3", "4", "5"]);
  assert.deepEqual(codeTerms("'; DROP TABLE products; -- 3kg"), ["3kg"], "only letters, digits, dots and hyphens survive");
});

// ---- the question set and the eval -------------------------------------------------------------

test("the question set has twelve questions: six per company, five answerable and one off-topic", () => {
  const set = loadQuestionSet();
  assert.equal(set.questions.length, 12);
  assert.equal(new Set(set.questions.map((q) => q.id)).size, 12, "ids are unique");
  for (const company of ["harbor", "summit"]) {
    const mine = set.questions.filter((q) => q.company === company);
    assert.equal(mine.length, 6, company);
    assert.equal(mine.filter((q) => q.expect === "abstain").length, 1, company);
  }
});

test("every expected citation points at a real passage of that company's documents", () => {
  for (const q of loadQuestionSet().questions) {
    if (q.expect === "abstain") continue;
    const expect = q.expect;
    const doc = loadPolicySet(q.company).find((d) => d.documentId === expect.document);
    assert.ok(doc, `${q.id}: no document ${expect.document}`);
    assert.ok(doc.passages.some((p) => p.line === expect.line), `${q.id}: ${expect.document} has no passage on line ${expect.line}`);
  }
});

test("the CI eval (test embedder) does not drop below evals/baseline.json", async () => {
  const baseline = JSON.parse(readFileSync(join(import.meta.dirname, "..", "evals", "baseline.json"), "utf8")).test;
  const result = (await prepareEval(testEmbedder))(THRESHOLDS.test.policy);
  assert.equal(result.threshold, baseline.threshold, "the baseline was recorded at the current threshold");
  assert.ok(result.foundTop3 >= baseline.found_top3, `found ${result.foundTop3} < baseline ${baseline.found_top3}`);
  assert.ok(result.correctAbstentions >= baseline.correct_abstentions, `abstentions ${result.correctAbstentions} < baseline ${baseline.correct_abstentions}`);
});

test("a search never crosses companies: each question is ranked only against its own company's passages", async () => {
  const result = (await prepareEval(testEmbedder))(0);
  const own = new Map(
    policySets().map((set) => [set, new Set(loadPolicySet(set).flatMap((d) => d.passages.map((p) => passageKey(d.documentId, p.line))))]),
  );
  for (const r of result.results) {
    const company = r.id.split("-")[0] as string;
    for (const key of r.returned) assert.ok(own.get(company)?.has(key), `${r.id} returned ${key}`);
  }
  // The same discount question gets each company's own rule.
  const texts = (set: string) => new Map(loadPolicySet(set).flatMap((d) => d.passages.map((p) => [passageKey(d.documentId, p.line), p.content])));
  const harbor = result.results.find((r) => r.id === "harbor-1");
  const summit = result.results.find((r) => r.id === "summit-1");
  const returnedRule = (set: string, keys: string[] | undefined, rule: RegExp) => (keys ?? []).some((k) => rule.test(texts(set).get(k) ?? ""));
  assert.ok(returnedRule("harbor", harbor?.returned, /at most 10% off/), "Harbor gets its 10% new-customer rule");
  assert.ok(returnedRule("summit", summit?.returned, /no discount on their first order/), "Summit gets its no-discount rule");
  assert.ok(!returnedRule("harbor", harbor?.returned, /no discount on their first order/), "Harbor never sees Summit's rule");
});
