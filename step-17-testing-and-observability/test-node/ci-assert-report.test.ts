// Step 17: the CI report check (scripts/ci-assert-report.ts). The reports below are SYNTHETIC,
// shaped like Vitest's JSON reporter output, and describe no real run.

import assert from "node:assert/strict";
import { test } from "node:test";
import { REQUIRED_FILES, checkReport } from "../scripts/ci-assert-report.ts";

const file = (name: string, statuses: string[]) => ({ name: `/home/runner/work/x/step-17/${name}`, status: "passed", assertionResults: statuses.map((status) => ({ status })) });

function report(files: ReturnType<typeof file>[], overrides: Record<string, unknown> = {}) {
  const all = files.flatMap((f) => f.assertionResults);
  return {
    numTotalTests: all.length,
    numPassedTests: all.filter((a) => a.status === "passed").length,
    numFailedTests: all.filter((a) => a.status === "failed").length,
    numPendingTests: all.filter((a) => a.status === "skipped" || a.status === "pending").length,
    numTodoTests: all.filter((a) => a.status === "todo").length,
    success: all.every((a) => a.status === "passed"),
    testResults: files,
    ...overrides,
  };
}

const complete = () => [...REQUIRED_FILES.map((name) => file(name, ["passed", "passed"])), file("test/sales-tools.test.ts", ["passed"])];

test("a complete, all-passing run with every required suite passes, and the counts are printed", () => {
  const { ok, lines } = checkReport(report(complete()));
  assert.equal(ok, true, lines.join("\n"));
  assert.ok(lines.includes("  test/tenancy/cross-tenant.test.ts: 2/2 passed"));
  assert.ok(lines.includes("total: 9/9 passed in 5 files"));
});

test("a run without the cross-tenant suite fails, even if everything in it passed", () => {
  const { ok, lines } = checkReport(report(complete().filter((f) => !f.name.endsWith("cross-tenant.test.ts"))));
  assert.equal(ok, false);
  assert.ok(lines.includes("FAIL: required suite missing from the run: test/tenancy/cross-tenant.test.ts"));
});

test("a skipped, todo or failed test fails the run", () => {
  for (const status of ["skipped", "todo", "failed"]) {
    const files = complete();
    files[0] = file(REQUIRED_FILES[0] as string, ["passed", status]);
    assert.equal(checkReport(report(files)).ok, false, status);
  }
});

test("a required suite whose tests were all skipped fails, and so does an empty run or a failed set-up", () => {
  const files = complete();
  files[1] = file(REQUIRED_FILES[1] as string, ["skipped"]);
  assert.match(checkReport(report(files)).lines.join("\n"), /required suite has no passed test: test\/tenant-isolation\.test\.ts/);
  assert.match(checkReport(report([])).lines.join("\n"), /FAIL: no test ran/);
  assert.match(checkReport(report(complete(), { success: false })).lines.join("\n"), /failed global set-up/);
});
