// Step 17: rewrites evals/tools.json from the server's own tools/list, offline. Reads the output of
// test/offline/eval-tools.test.ts (npm run evals:snapshot pipes it here), which prints the fresh
// list in numbered chunks only when it differs from the file. No network is used.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const input = readFileSync(0, "utf8");
const chunks = input
  .split(/\r?\n/)
  .map((line) => /EVAL_TOOLS(\d{8}):(.*)$/.exec(line))
  .filter((m): m is RegExpExecArray => m !== null)
  .sort((a, b) => Number(a[1]) - Number(b[1]));
if (chunks.length === 0) {
  console.log("evals/tools.json already matches the server: nothing to write.");
} else {
  const parsed = JSON.parse(chunks.map((m) => m[2]).join("")) as { tools: { name: string }[] };
  writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "tools.json"), `${JSON.stringify(parsed, null, 2)}\n`);
  console.log(`evals/tools.json rewritten with ${parsed.tools.length} tools. Review the diff before committing.`);
}
