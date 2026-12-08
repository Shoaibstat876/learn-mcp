// npm run eval:retrieval      -> the measured run: bge-m3 through the Workers AI REST API (.env.ai)
// npm run eval:retrieval:ci   -> CI: the deterministic test embedder, no network; fails (exit 1)
//                                if found-in-top-three or correct abstentions drop below
//                                evals/baseline.json
// Options:
//   --embedder test|bge-m3   which embedder (default bge-m3)
//   --check                  compare with evals/baseline.json and fail on a drop
//   --sweep                  also print both numbers for a range of thresholds (to tune)
//   --write-baseline         record this run's numbers as the embedder's baseline
// The threshold is the one the Worker uses (src/search/ranking.ts), so the eval measures the
// server as it is deployed.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { THRESHOLDS } from "../src/search/ranking.ts";
import { testEmbedder } from "../src/search/test-embedder.ts";
import { isEmbedderId, type Embedder } from "../src/search/vectors.ts";
import { Baseline, BASELINE_FILE, prepareEval, type EvalResult } from "./retrieval-eval.ts";
import { restEmbedder } from "./workers-ai-rest.ts";

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function report(result: EvalResult): void {
  console.log(`embedder: ${result.embedder}  threshold: ${result.threshold}`);
  for (const r of result.results) {
    const best = r.best === null ? "-" : r.best.toFixed(3);
    console.log(`  ${r.pass ? "PASS" : "FAIL"}  ${r.id.padEnd(9)} expected ${r.expected.padEnd(17)} got ${r.returned.length === 0 ? "abstain" : r.returned.join(", ")}  (best ${best})`);
  }
  console.log(`found in top three:  ${result.foundTop3}/${result.answerable}`);
  console.log(`correct abstentions: ${result.correctAbstentions}/${result.offTopic}`);
}

async function main(): Promise<void> {
  const embedderName = option("--embedder") ?? "bge-m3";
  if (!isEmbedderId(embedderName)) throw new Error("--embedder must be test or bge-m3");
  const embedder: Embedder = embedderName === "test" ? testEmbedder : restEmbedder();
  const score = await prepareEval(embedder);
  const result = score(THRESHOLDS[embedderName].policy);
  report(result);

  if (process.argv.includes("--sweep")) {
    console.log("threshold sweep (found / abstentions):");
    for (let t = 0.1; t <= 0.851; t += 0.05) {
      const r = score(Math.round(t * 100) / 100);
      console.log(`  ${r.threshold.toFixed(2)}  ${r.foundTop3}/${r.answerable}  ${r.correctAbstentions}/${r.offTopic}`);
    }
  }

  const baselines = existsSync(BASELINE_FILE) ? Baseline.parse(JSON.parse(readFileSync(BASELINE_FILE, "utf8"))) : {};
  if (process.argv.includes("--write-baseline")) {
    baselines[embedderName] = { threshold: result.threshold, found_top3: result.foundTop3, correct_abstentions: result.correctAbstentions };
    writeFileSync(BASELINE_FILE, `${JSON.stringify(baselines, null, 2)}\n`);
    console.log(`baseline for ${embedderName} written to evals/baseline.json`);
  }
  if (process.argv.includes("--check")) {
    const baseline = baselines[embedderName];
    if (baseline === undefined) throw new Error(`evals/baseline.json has no baseline for ${embedderName}.`);
    const drops = [
      result.foundTop3 < baseline.found_top3 ? `found in top three dropped ${baseline.found_top3} -> ${result.foundTop3}` : "",
      result.correctAbstentions < baseline.correct_abstentions ? `correct abstentions dropped ${baseline.correct_abstentions} -> ${result.correctAbstentions}` : "",
    ].filter(Boolean);
    if (drops.length > 0) {
      console.error(`RETRIEVAL GOT WORSE: ${drops.join("; ")}`);
      process.exitCode = 1;
      return;
    }
    console.log(`OK: no drop against the ${embedderName} baseline (${baseline.found_top3}/${result.answerable} found, ${baseline.correct_abstentions}/${result.offTopic} abstentions).`);
  }
}

main().catch((error: unknown) => {
  console.error(`eval: ${(error as Error).message}`);
  process.exitCode = 1;
});
