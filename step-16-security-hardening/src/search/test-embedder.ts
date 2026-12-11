// The deterministic test embedder (step 08, field guide F4). Unit tests and CI use it instead of
// bge-m3, so they need no network, no Cloudflare login and no Neurons, and give the same vectors on
// every run and every machine.
//
// It is NOT a model of meaning. It hashes words (lightly stemmed, common words dropped) and each
// word's three-letter pieces into 1,024 slots, so texts that share words point the same way.
// Questions phrased in quite different words score low with it, which is why the measured
// retrieval numbers in NOTES.md come from the real model, and CI only checks that the numbers
// this embedder gets never drop (evals/baseline.json).

import { EMBEDDING_DIMENSIONS, type Embedder } from "./vectors.ts";

const STOP_WORDS = new Set(
  ("a an and any are as at be been but by can could do does for from get gets give given has have how i if in is it its " +
    "may me must my no not of on or our so than that the their them then there these they this to up us was we what when " +
    "where which who whom why will with would you your")
    .split(" "),
);

/** A crude, fixed stemmer: enough to make "returns" and "returned" share a slot. */
function stem(word: string): string {
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (word.length > suffix.length + 2 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
  }
  return word;
}

/** FNV-1a: a small, fixed hash, so every run maps a word to the same slot. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function add(vector: number[], feature: string, weight: number): void {
  const h = hash(feature);
  // One bit of the hash picks the sign, so unrelated features cancel out instead of piling up.
  vector[h % EMBEDDING_DIMENSIONS] = (vector[h % EMBEDDING_DIMENSIONS] as number) + ((h >>> 31) === 1 ? -weight : weight);
}

/** One text to one unit-length vector of 1,024 numbers. */
export function testEmbed(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, " ")
    .split(" ")
    .filter((w) => w.length > 0 && !STOP_WORDS.has(w))
    .map(stem);
  for (const word of words) {
    add(vector, `w:${word}`, 1);
    // Three-letter pieces give partial credit to related forms ("refund" and "refunds").
    const padded = `^${word}$`;
    for (let i = 0; i + 3 <= padded.length; i++) add(vector, `t:${padded.slice(i, i + 3)}`, 0.25);
  }
  const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  // A text with no usable words still gets a valid (non-zero) vector, far from everything else.
  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((x) => x / norm);
}

export const testEmbedder: Embedder = {
  id: "test",
  async embed(texts) {
    return texts.map(testEmbed);
  },
};
