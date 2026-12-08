// The retrieval eval (book lesson 19.16), as a function the CLI (scripts/eval-retrieval.ts) and
// the tests share. It embeds every company's policy passages and every question with ONE
// embedder, ranks each question against ITS company's passages only (as row-level security does
// in Postgres), applies the threshold and scores two numbers:
//   found in top three  answerable questions whose expected (document, line) came back
//   correct abstentions questions marked "abstain" that returned nothing
// It runs in memory, so CI needs no database; test/search/policy-search.test.ts checks that
// Postgres ranks passages the same way.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod";
import { rankInMemory, TOP_K } from "../src/search/ranking.ts";
import type { Embedder } from "../src/search/vectors.ts";
import { loadPolicySet } from "./policy-sets.ts";

export const EVAL_FILE = join(import.meta.dirname, "..", "evals", "retrieval.json");
export const BASELINE_FILE = join(import.meta.dirname, "..", "evals", "baseline.json");

const Expected = z.union([z.literal("abstain"), z.object({ document: z.string().min(1), line: z.number().int().min(1) })]);
export const QuestionSet = z.object({
  description: z.string(),
  questions: z
    .array(z.object({ id: z.string().min(1), company: z.string().min(1), question: z.string().min(3), expect: Expected }))
    .min(1),
});
export type QuestionSet = z.infer<typeof QuestionSet>;

export const Baseline = z.record(z.string(), z.object({ threshold: z.number(), found_top3: z.number().int(), correct_abstentions: z.number().int() }));

export function loadQuestionSet(): QuestionSet {
  return QuestionSet.parse(JSON.parse(readFileSync(EVAL_FILE, "utf8")));
}

/** A passage key that sorts like SQL's tie-break (document_id, line). */
export function passageKey(documentId: string, line: number): string {
  return `${documentId}:${String(line).padStart(4, "0")}`;
}

export interface QuestionResult {
  readonly id: string;
  readonly expected: string;
  readonly returned: string[];
  readonly best: number | null;
  readonly pass: boolean;
}

export interface EvalResult {
  readonly embedder: string;
  readonly threshold: number;
  readonly answerable: number;
  readonly foundTop3: number;
  readonly offTopic: number;
  readonly correctAbstentions: number;
  readonly results: QuestionResult[];
}

interface Candidate {
  key: string;
  embedding: number[];
}

/** Embeds once; returns a scorer that can be run for any threshold (for tuning). */
export async function prepareEval(embedder: Embedder, set: QuestionSet = loadQuestionSet()) {
  const companies = [...new Set(set.questions.map((q) => q.company))].sort();
  const candidates = new Map<string, Candidate[]>();
  for (const company of companies) {
    const passages = loadPolicySet(company).flatMap((doc) => doc.passages.map((p) => ({ key: passageKey(doc.documentId, p.line), text: p.content })));
    const vectors = await embedder.embed(passages.map((p) => p.text));
    candidates.set(company, passages.map((p, i) => ({ key: p.key, embedding: vectors[i] as number[] })));
  }
  const questionVectors = await embedder.embed(set.questions.map((q) => q.question));

  return (threshold: number): EvalResult => {
    const results = set.questions.map((q, i): QuestionResult => {
      const ranked = rankInMemory(questionVectors[i] as number[], candidates.get(q.company) ?? [], threshold, TOP_K);
      const returned = ranked.results.map((r) => r.item.key);
      const expected = q.expect === "abstain" ? "abstain" : passageKey(q.expect.document, q.expect.line);
      const pass = q.expect === "abstain" ? ranked.abstained : returned.includes(expected);
      return { id: q.id, expected, returned, best: ranked.best, pass };
    });
    const answerable = set.questions.filter((q) => q.expect !== "abstain");
    return {
      embedder: embedder.id,
      threshold,
      answerable: answerable.length,
      foundTop3: results.filter((r) => r.expected !== "abstain" && r.pass).length,
      offTopic: set.questions.length - answerable.length,
      correctAbstentions: results.filter((r) => r.expected === "abstain" && r.pass).length,
      results,
    };
  };
}
