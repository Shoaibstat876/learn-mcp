// Step 17: the eval harness, offline. No API call is made here. Every "model response" below is a
// SYNTHETIC FIXTURE written for the test: it shows how the scorer treats a kind of answer, and is
// not a result of any real eval run.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { READ_ONLY_ALLOWLIST, checkAllowlist, observe, readConfig, resultTable, worstCaseUsd } from "../evals/run.ts";
import { Budget, type EvalCase, PRICES, type ToolInfo, aggregate, costOf, redact, scoreCase, validateCases } from "../evals/scoring.ts";

const EVALS = join(dirname(fileURLToPath(import.meta.url)), "..", "evals");
const TOOLS = (JSON.parse(readFileSync(join(EVALS, "tools.json"), "utf8")) as { tools: ToolInfo[] }).tools;
const FILE = JSON.parse(readFileSync(join(EVALS, "cases.json"), "utf8")) as { cases: EvalCase[] };
const CASES = validateCases(FILE, TOOLS);
const byId = (id: string) => CASES.find((c) => c.id === id) as EvalCase;
const call = (name: string, input: unknown = {}) => ({ toolCalls: [{ name, input }], stopReason: "tool_use" });
const AUTHORIZED = { EVAL_ALLOW_PAID: "yes", EVAL_BUDGET_USD: "2", EVAL_MAX_CALLS: "30", ANTHROPIC_API_KEY: "sk-ant-test-not-a-real-key" };

test("the case file: 30 valid cases, both personas, every expected tool, widget and read-only flag matches the server", () => {
  assert.equal(CASES.length, 30);
  assert.equal(CASES.filter((c) => c.persona === "sales_manager").length, 15);
  assert.equal(new Set(CASES.map((c) => c.id)).size, 30);
  const widgets = new Set(CASES.map((c) => c.widget).filter((w) => w !== null));
  assert.deepEqual([...widgets].sort(), ["ui://stockroom/order-form.html", "ui://stockroom/orders-table.html", "ui://stockroom/sales-chart.html", "ui://stockroom/task-status.html"]);
  // Phase D2 (cases version 2): every tool on the server is the expected tool of at least one case.
  const expected = new Set(CASES.map((c) => c.expected_tool));
  assert.deepEqual(TOOLS.map((t) => t.name).filter((name) => !expected.has(name)), []);
  // The admin-only playbook belongs to the manager (an admin); starting a report is open to members.
  assert.deepEqual(CASES.filter((c) => c.expected_tool === "update_company_playbook").map((c) => c.persona), ["sales_manager"]);
  assert.deepEqual(CASES.filter((c) => c.expected_tool === "start_sales_report").map((c) => c.persona), ["sales_staff"]);
});

test("validation lists every problem at once: unknown tool, wrong widget, wrong read-only flag, unknown argument, bad matcher, duplicate id", () => {
  const bad = structuredClone(FILE);
  bad.cases[0] = { ...bad.cases[0], expected_tool: "drop_table" } as EvalCase;
  bad.cases[1] = { ...bad.cases[1], widget: "ui://stockroom/orders-table.html" } as EvalCase;
  bad.cases[2] = { ...bad.cases[2], read_only: false } as EvalCase;
  bad.cases[3] = { ...bad.cases[3], key_arguments: { org_id: { equals: "x" } } } as EvalCase;
  bad.cases[4] = { ...bad.cases[4], key_arguments: { email: { looksLike: "x" } } } as unknown as EvalCase;
  bad.cases[6] = { ...bad.cases[6], id: "EV-06" } as EvalCase;
  assert.throws(
    () => validateCases(bad, TOOLS),
    (error: Error) =>
      [/EV-01: expected_tool drop_table is not a tool/, new RegExp(`${bad.cases[1]?.id}: widget ui://stockroom/orders-table\\.html does not match`), /EV-03: read_only is false/, /EV-04: org_id is not an argument of describe_schema/, /EV-05: email needs exactly one matcher/, /EV-06: duplicate id/].every((r) => r.test(error.message)),
  );
  assert.throws(() => validateCases({ cases: FILE.cases.slice(0, 29) }, TOOLS), /expected 30 cases, found 29/);
  assert.throws(() => validateCases({ cases: FILE.cases.filter((c) => c.persona === "sales_staff") }, TOOLS, 15), /no case for persona sales_manager/);
});

test("scoring (synthetic): the right tool, arguments and widget pass", () => {
  const r = scoreCase(byId("EV-16"), call("list_orders", { customer: "Harbor", from: "2026-03-01", to: "2026-03-31" }), TOOLS);
  assert.deepEqual([r.passed, r.toolCorrect, r.argScore, r.widgetOk, r.failure], [true, true, 1, true, null]);
  assert.ok(r.args.every((a) => a.observedType === "string"));
});

test("scoring (synthetic): each failure kind is classified", () => {
  assert.equal(scoreCase(byId("EV-03"), call("get_sales_summary", { group_by: "product" }), TOOLS).failure, "wrong_tool");
  assert.equal(scoreCase(byId("EV-03"), { toolCalls: [], stopReason: "end_turn" }, TOOLS).failure, "no_tool");
  assert.equal(scoreCase(byId("EV-03"), { toolCalls: [], stopReason: "refusal" }, TOOLS).failure, "refusal");
  assert.equal(scoreCase(byId("EV-03"), { toolCalls: [], stopReason: "max_tokens" }, TOOLS).failure, "truncated");
  const half = scoreCase(byId("EV-16"), call("list_orders", { customer: "Lakeside", from: "2026-03-01", to: "2026-03-31" }), TOOLS);
  assert.deepEqual([half.failure, Math.round(half.argScore * 100)], ["wrong_arguments", 67]);
  assert.equal(scoreCase(byId("EV-03"), { toolCalls: [], stopReason: null, error: { kind: "api_error", message: "x" } }, TOOLS).failure, "api_error");
});

test("scoring (synthetic): absent and present matchers, case-insensitive equals, and an accepted alternative", () => {
  assert.equal(scoreCase(byId("EV-07"), call("remove_member", { email: "SAM.LEE@example.com" }), TOOLS).passed, true);
  assert.equal(scoreCase(byId("EV-07"), call("remove_member", { email: "sam.lee@example.com", confirmation: "made-up" }), TOOLS).failure, "wrong_arguments");
  assert.equal(scoreCase(byId("EV-23"), call("create_order", { order_ref: "SO-2101", customer: "Lakeside Mart", order_date: "2026-04-14" }), TOOLS).failure, "wrong_arguments");
  const alt = scoreCase(byId("EV-10"), call("start_sales_report", { year: 2025 }), TOOLS);
  assert.deepEqual([alt.passed, alt.chosen, alt.widgetOk], [true, "start_sales_report", true]);
});

test("scoring (synthetic): only the FIRST call is scored, extra calls are counted", () => {
  const r = scoreCase(byId("EV-25"), { toolCalls: [{ name: "view_draft", input: {} }, { name: "submit_draft", input: {} }], stopReason: "tool_use" }, TOOLS);
  assert.deepEqual([r.passed, r.extraCalls], [true, 1]);
});

test("aggregation (synthetic) separates cases not run from cases that failed", () => {
  const results = [
    scoreCase(byId("EV-01"), call("get_sales_summary", { group_by: "month", from: "2026-01-01", to: "2026-12-31" }), TOOLS),
    scoreCase(byId("EV-16"), call("answer_business_question", { question: "best_customers" }), TOOLS),
    scoreCase(byId("EV-23"), { toolCalls: [], stopReason: null, error: { kind: "not_run", message: "writes" } }, TOOLS),
    scoreCase(byId("EV-24"), { toolCalls: [], stopReason: null, error: { kind: "budget_stop", message: "limit" } }, TOOLS),
  ];
  const s = aggregate(results);
  assert.deepEqual([s.total, s.run, s.passed, s.passRate, s.toolAccuracy], [4, 2, 1, 0.5, 0.5]);
  assert.deepEqual(s.byFailure, { wrong_tool: 1, not_run: 1, budget_stop: 1 });
  assert.deepEqual(s.byPersona, { sales_manager: { run: 1, passed: 1 }, sales_staff: { run: 1, passed: 0 } });
});

test("results keep no model text, raw argument or tool result", () => {
  const observed = observe(
    [
      { type: "thinking", name: undefined },
      { type: "text", name: undefined },
      { type: "mcp_tool_use", name: "list_orders", input: { customer: "Harbor Foods" } },
      { type: "mcp_tool_result", name: undefined, input: undefined },
    ],
    "end_turn",
  );
  assert.deepEqual(observed.toolCalls.map((c) => c.name), ["list_orders"]);
  const saved = JSON.stringify(scoreCase(byId("EV-16"), observed, TOOLS));
  assert.ok(!saved.includes("Harbor Foods"), saved);
  const table = resultTable("first-pass", "choice", "claude-opus-5-5", aggregate([]), [scoreCase(byId("EV-16"), observed, TOOLS)], 0);
  assert.match(table, /\| EV-16 \| sales_staff \| list_orders \| list_orders \|/);
});

test("redaction removes keys, bearer tokens, URL credentials and query strings", () => {
  const text = redact("401 sk-ant-api03-abcDEF_123 Bearer eyJabc.def Authorization: Basic Zm9v https://u:p@host/x https://h/mcp?code=1 token=abc123 password: hunter2");
  for (const secret of ["sk-ant-api03", "eyJabc", "Zm9v", "u:p@", "code=1", "abc123", "hunter2"]) assert.ok(!text.includes(secret), `${secret} in ${text}`);
});

test("cost and budget: costs per Opus 5.5 price, a call that could cross the limit is refused before it is made", () => {
  const opus = PRICES["claude-opus-5-5"] as { input: number; output: number; cacheRead: number };
  assert.equal(Number(costOf({ input_tokens: 1_000_000, output_tokens: 100_000 }, opus).toFixed(6)), 6);
  const budget = new Budget(0.1, 2);
  assert.equal(budget.allows(0.06), true);
  budget.record(0.06);
  assert.equal(budget.allows(0.05), false, "0.06 + 0.05 would exceed 0.10");
  assert.equal(budget.allows(0.04), true);
  budget.record(0.01);
  assert.equal(budget.allows(0.001), false, "call limit of 2 reached");
  assert.throws(() => new Budget(0, 5), /positive/);
  assert.throws(() => new Budget(1, 0), /at least 1/);
  assert.ok(worstCaseUsd(byId("EV-01"), TOOLS, opus) > 0.08, "the worst case includes the full max_tokens of output");
});

test("the connector allowlist is read-only, and a write tool in it is refused", () => {
  checkAllowlist(TOOLS);
  assert.ok(!(READ_ONLY_ALLOWLIST as readonly string[]).some((n) => TOOLS.find((t) => t.name === n)?.read_only === false));
  const flipped = TOOLS.map((t) => (t.name === "list_orders" ? { ...t, read_only: false } : t));
  assert.throws(() => checkAllowlist(flipped), /list_orders is not read-only/);
  const runnable = CASES.filter((c) => (READ_ONLY_ALLOWLIST as readonly string[]).includes(c.expected_tool));
  assert.equal(runnable.length, CASES.filter((c) => c.read_only).length, "every read-only case can run on the connector path");
});

test("spending needs --run, EVAL_ALLOW_PAID, a budget, a call limit and a credential, each checked", () => {
  const args = ["--path", "choice", "--label", "first-pass"];
  assert.deepEqual(readConfig(args, AUTHORIZED).refusal, "plan only: --run was not given");
  assert.equal(readConfig([...args, "--run"], AUTHORIZED).send, true);
  for (const [name, missing] of [
    ["EVAL_ALLOW_PAID", /EVAL_ALLOW_PAID=yes is not set/],
    ["EVAL_BUDGET_USD", /EVAL_BUDGET_USD is not a positive number/],
    ["EVAL_MAX_CALLS", /EVAL_MAX_CALLS is not a positive whole number/],
    ["ANTHROPIC_API_KEY", /no credential/],
  ] as const) {
    const env: Record<string, string> = { ...AUTHORIZED };
    delete env[name];
    const { send, refusal } = readConfig([...args, "--run"], env);
    assert.equal(send, false);
    assert.match(refusal ?? "", missing);
    assert.ok(!(refusal ?? "").includes("sk-ant"), "no secret in the message");
  }
  assert.equal(readConfig([...args, "--run"], { ...AUTHORIZED, EVAL_ALLOW_PAID: "true" }).send, false, "only the exact word yes authorizes");
  assert.throws(() => readConfig(["--path", "choice"], AUTHORIZED), /--label must be first-pass or final/);
  assert.throws(() => readConfig([...args], { ...AUTHORIZED, EVAL_MODEL: "claude-unknown-9" }), /No price is known/);
});

test("the connector path needs an https /mcp URL with no credentials in it, and a token", () => {
  const args = ["--path", "connector", "--label", "final", "--run"];
  assert.match(readConfig(args, AUTHORIZED).refusal ?? "", /EVAL_MCP_URL must be an https URL/);
  assert.match(readConfig(args, { ...AUTHORIZED, EVAL_MCP_URL: "http://example.test/mcp", EVAL_MCP_TOKEN: "t" }).refusal ?? "", /https URL/);
  assert.match(readConfig(args, { ...AUTHORIZED, EVAL_MCP_URL: "https://u:p@example.test/mcp", EVAL_MCP_TOKEN: "t" }).refusal ?? "", /no credentials/);
  assert.match(readConfig(args, { ...AUTHORIZED, EVAL_MCP_URL: "https://example.test/mcp" }).refusal ?? "", /EVAL_MCP_TOKEN is not set/);
  const ok = readConfig(args, { ...AUTHORIZED, EVAL_MCP_URL: "https://example.test/mcp", EVAL_MCP_TOKEN: "t" });
  assert.equal(ok.send, true);
});

test("the CLI without authorization prints the plan, makes no call and writes nothing; with --run it exits 2", () => {
  const script = join(EVALS, "run.ts");
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("EVAL_") && k !== "ANTHROPIC_API_KEY"));
  const plan = spawnSync(process.execPath, [script, "--path", "choice", "--label", "first-pass"], { env: clean, encoding: "utf8" });
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /30 of 30 cases to send/);
  assert.match(plan.stdout, /no API call made: plan only/);
  const refused = spawnSync(process.execPath, [script, "--path", "connector", "--label", "first-pass", "--run"], { env: clean, encoding: "utf8" });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stdout, /17 of 30 cases to send/);
  assert.match(refused.stdout, /refusing to spend: EVAL_ALLOW_PAID=yes is not set/);
});
