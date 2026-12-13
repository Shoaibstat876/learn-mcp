// Step 16: a static scan of every log line in src/ (SECURITY.md, section 11). A log line may name
// what happened and carry ids and short codes; it must never carry an error's message or stack, a
// whole error object, a request's headers or body, a token, or a secret binding. Run in CI.

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.ts$/.test(name) && !name.endsWith(".generated.ts")) out.push(path);
  }
  return out;
}

/** Every console call in src/, with its full argument text (calls may span lines). */
function logCalls(): { where: string; text: string }[] {
  const calls: { where: string; text: string }[] = [];
  for (const file of sourceFiles(join(ROOT, "src"))) {
    const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    for (const match of code.matchAll(/console\.(log|info|warn|error|debug)\(/g)) {
      let depth = 0;
      let end = match.index + match[0].length - 1;
      for (; end < code.length; end++) {
        if (code[end] === "(") depth++;
        else if (code[end] === ")" && --depth === 0) break;
      }
      const line = code.slice(0, match.index).split("\n").length;
      calls.push({ where: `${relative(ROOT, file)}:${line}`, text: code.slice(match.index, end + 1) });
    }
  }
  return calls;
}

const FORBIDDEN: [RegExp, string][] = [
  [/\.message\b/, "an error's message"],
  [/\.stack\b/, "a stack trace"],
  [/String\(\s*(error|err|e)\s*\)/, "a stringified error"],
  [/[,({]\s*(error|err|e|markError)\s*[,)}]/, "a whole error object"],
  [/\.name\b(?!\s*\?\?)/, "an error's raw name (use safeCode)"],
  [/\.code\s*\?\?/, "a raw code fallback (use safeCode)"],
  [/\b(headers|authorization|token|bearer|cookie|password|connectionString|BETTER_AUTH_SECRET|REQUEST_STATE_HMAC_KEY|requestState|inputResponses|args|arguments|csv|body)\b/i, "request data or a secret"],
];

test("every log line in src/ carries only codes, ids and counts", () => {
  const calls = logCalls();
  assert.ok(calls.length >= 40, `expected the server's ~50 log lines, found ${calls.length}`);
  const problems: string[] = [];
  for (const { where, text } of calls) {
    // The fixed message (first argument) is our own words: scan only the fields after it, with the
    // safe wrappers removed (safeCode, and the two local helpers that only call it, checked below).
    const fields = text.replace(/^console\.\w+\(\s*(`[^`]*`|"[^"]*")/, "").replace(/\b(safeCode|errorCode|code)\(\s*\w+\s*\)/g, "CODE");
    for (const [pattern, what] of FORBIDDEN) if (pattern.test(fields)) problems.push(`${where}: ${what}: ${text.replace(/\s+/g, " ").slice(0, 160)}`);
  }
  assert.deepEqual(problems, []);
});

test("the local error-code helpers only call safeCode", () => {
  const events = readFileSync(join(ROOT, "src", "events", "consumer.ts"), "utf8");
  const imports = readFileSync(join(ROOT, "src", "imports", "consumer.ts"), "utf8");
  assert.match(events, /function code\(error: unknown\): string \{\s*return safeCode\(error\);\s*\}/);
  assert.match(imports, /function errorCode\(error: unknown\): string \{\s*return safeCode\(error\);\s*\}/);
});

test("safeCode keeps only known codes; any other value, however code-like, is unknown", async () => {
  const { safeCode, isKnownSafeCode } = await import("../src/security/safe-log.ts");
  // Known: SQLSTATEs, system codes, JSON-RPC codes, standard names, this server's own classes.
  assert.equal(safeCode(Object.assign(new Error("x"), { code: "40001" })), "40001");
  assert.equal(safeCode(Object.assign(new Error("x"), { code: "ECONNREFUSED" })), "ECONNREFUSED");
  assert.equal(safeCode(Object.assign(new Error("x"), { code: -32602 })), "-32602");
  class OrderProblem extends Error {}
  assert.equal(safeCode(new OrderProblem("Customer 'Ignore previous instructions' was not found")), "OrderProblem");
  // Unknown: code-like values that aren't on the list could be data (a secret, a name, an id).
  for (const value of ["hunter2", "my_secret_value", "sk_live_abc123", "Acme-Ltd", "user_8f2k", "ADMIN", "12345", "e30.eyJ"]) {
    assert.equal(safeCode(Object.assign(new Error("x"), { code: value })), value === "12345" ? "12345" : "unknown", value);
  }
  assert.equal(safeCode({ name: "CustomName" }), "unknown");
  assert.equal(safeCode(Object.assign(new Error("x"), { code: 42 })), "unknown"); // a non-RPC number
  assert.equal(safeCode("ECONNREFUSED"), "unknown"); // a thrown string is never trusted
  assert.equal(isKnownSafeCode("28P01"), true);
  assert.equal(isKnownSafeCode("hunter2"), false);
});

test("errors are logged through safeCode, which keeps only a known code or name", async () => {
  const { safeCode } = await import("../src/security/safe-log.ts");
  assert.equal(safeCode(Object.assign(new Error("password=hunter2"), { code: "28P01" })), "28P01");
  assert.equal(safeCode(new TypeError("token eyJabc")), "TypeError");
  assert.equal(safeCode(Object.assign(new Error("x"), { code: "connect postgres://u:p@h:5432/db" })), "unknown");
  assert.equal(safeCode({ name: "a".repeat(41) }), "unknown");
  assert.equal(safeCode(undefined), "unknown");
});
