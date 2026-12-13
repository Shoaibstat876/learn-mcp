// Step 17: reads a Vitest JSON report and fails unless the run was complete. Used by CI after the
// database suite (npm run test:db:ci), so the cross-tenant suite can never be dropped, skipped or
// filtered out of a passing run without the workflow failing.
//
//   node scripts/ci-assert-report.ts <report.json>
//
// It fails when: any test failed; any test was skipped, todo or pending; no test ran; or a
// required file is missing from the report or has no passed test. It prints the counts, which are
// the evidence for NOTES.md (unique tests per file and in total).

import { readFileSync } from "node:fs";

/** The suites that prove tenant isolation (README: "the cross-tenant suite runs in CI on every push"). */
export const REQUIRED_FILES = [
  "test/tenancy/cross-tenant.test.ts",
  "test/tenant-isolation.test.ts",
  "test/connector-role.test.ts",
  "test/data-matrix.test.ts",
];

interface AssertionResult {
  status: string;
  fullName?: string;
}
interface FileResult {
  name: string;
  status: string;
  assertionResults: AssertionResult[];
}
interface Report {
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
  numTodoTests: number;
  success: boolean;
  testResults: FileResult[];
}

export function checkReport(report: Report): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  const problems: string[] = [];
  const relative = (name: string) => name.replace(/\\/g, "/").replace(/^.*?(test\/)/, "$1");
  const files = new Map(report.testResults.map((file) => [relative(file.name), file]));
  for (const [name, file] of [...files.entries()].sort()) {
    const passed = file.assertionResults.filter((a) => a.status === "passed").length;
    lines.push(`  ${name}: ${passed}/${file.assertionResults.length} passed`);
  }
  if (report.numTotalTests === 0) problems.push("no test ran");
  if (report.numFailedTests > 0) problems.push(`${report.numFailedTests} test(s) failed`);
  if (report.numPendingTests > 0 || report.numTodoTests > 0) problems.push(`${report.numPendingTests} skipped and ${report.numTodoTests} todo test(s): a required run must not skip`);
  const notPassed = report.testResults.flatMap((f) => f.assertionResults).filter((a) => a.status !== "passed").length;
  if (notPassed > 0 && report.numFailedTests === 0) problems.push(`${notPassed} test(s) did not pass`);
  for (const required of REQUIRED_FILES) {
    const file = files.get(required);
    if (file === undefined) problems.push(`required suite missing from the run: ${required}`);
    else if (!file.assertionResults.some((a) => a.status === "passed")) problems.push(`required suite has no passed test: ${required}`);
  }
  if (!report.success && problems.length === 0) problems.push("the run reported failure (for example, a failed global set-up)");
  lines.push(`total: ${report.numPassedTests}/${report.numTotalTests} passed in ${report.testResults.length} files`);
  for (const problem of problems) lines.push(`FAIL: ${problem}`);
  return { ok: problems.length === 0, lines };
}

if (import.meta.main) {
  const path = process.argv[2];
  if (path === undefined) throw new Error("Usage: node scripts/ci-assert-report.ts <vitest-report.json>");
  const { ok, lines } = checkReport(JSON.parse(readFileSync(path, "utf8")) as Report);
  for (const line of lines) console.log(line);
  process.exitCode = ok ? 0 : 1;
}
