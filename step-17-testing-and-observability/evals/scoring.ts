// Step 17: the eval scorer. Pure functions with no network and no SDK, so test-node/evals.test.ts
// can check every rule offline. evals/run.ts calls the model and hands what it chose to these.
//
// What a case scores (evals/cases.json):
//   tool       the FIRST tool the model calls is the expected one (or one the case also accepts)
//   arguments  each key argument passes its matcher; argScore is the share that pass
//   widget     the chosen tool shows the widget the case expects (from evals/tools.json)
// A case passes only when all three hold. Everything the model wrote is reduced to these facts:
// results never hold its text, the raw arguments or a tool's result, so nothing customer-shaped or
// secret ends up in evals/results/.

export const PERSONAS = ["sales_manager", "sales_staff"] as const;
export type Persona = (typeof PERSONAS)[number];

export type Matcher =
  | { equals: string | number | boolean }
  | { contains: string }
  | { anyOf: (string | number | boolean)[] }
  | { present: true }
  | { absent: true };

export interface EvalCase {
  id: string;
  persona: Persona;
  prompt: string;
  expected_tool: string;
  also_acceptable?: string[];
  key_arguments: Record<string, Matcher>;
  widget: string | null;
  read_only: boolean;
  scoring: string;
}

export interface ToolInfo {
  name: string;
  description: string;
  input_schema: { type: "object"; properties?: Record<string, unknown>; required?: string[] };
  read_only: boolean;
  widget: string | null;
}

/** What one call to the model produced, reduced to what the scorer needs. */
export interface Observed {
  toolCalls: { name: string; input: unknown }[];
  stopReason: string | null;
  error?: { kind: "api_error" | "auth_error" | "budget_stop" | "not_run"; message: string };
}

export const FAILURES = [
  "wrong_tool", // called a tool, but not the expected one
  "no_tool", // answered without calling a tool
  "wrong_arguments", // right tool, a key argument failed its matcher
  "wrong_widget", // right tool and arguments, but the tool's widget is not the expected one
  "refusal", // the model declined (stop_reason refusal)
  "truncated", // ran out of max_tokens before choosing
  "api_error", // the request failed; never retried automatically
  "auth_error", // credentials refused; the run stops
  "budget_stop", // not run: the spending limit or call limit was reached
  "not_run", // not run on this path (a tool that writes, on the connector path)
] as const;
export type Failure = (typeof FAILURES)[number];

export interface ArgCheck {
  name: string;
  matcher: string; // the matcher's kind, e.g. "equals"
  ok: boolean;
  observedType: string; // the type of what the model sent, never its value
}

export interface CaseResult {
  id: string;
  persona: Persona;
  expected: string;
  chosen: string | null;
  toolCorrect: boolean;
  argScore: number;
  args: ArgCheck[];
  widgetOk: boolean;
  passed: boolean;
  failure: Failure | null;
  extraCalls: number;
  stopReason: string | null;
}

const MATCHER_KINDS = ["equals", "contains", "anyOf", "present", "absent"] as const;

/**
 * Checks the case file against the tools the server really has. Collects every problem and
 * throws them together, so one run shows all of them. Returns the cases typed.
 */
export function validateCases(input: unknown, tools: readonly ToolInfo[], expectedCount = 30): EvalCase[] {
  const problems: string[] = [];
  const byName = new Map(tools.map((t) => [t.name, t]));
  const list = (input as { cases?: unknown })?.cases;
  if (!Array.isArray(list)) throw new Error("Eval cases: the file needs a cases array.");
  if (list.length !== expectedCount) problems.push(`expected ${expectedCount} cases, found ${list.length}`);
  const ids = new Set<string>();
  for (const [index, raw] of list.entries()) {
    const c = raw as Partial<EvalCase>;
    const where = `case ${typeof c.id === "string" ? c.id : `#${index + 1}`}`;
    if (typeof c.id !== "string" || !/^EV-\d{2}$/.test(c.id)) problems.push(`${where}: id must look like EV-01`);
    else if (ids.has(c.id)) problems.push(`${where}: duplicate id`);
    else ids.add(c.id);
    if (!PERSONAS.includes(c.persona as Persona)) problems.push(`${where}: persona must be ${PERSONAS.join(" or ")}`);
    if (typeof c.prompt !== "string" || c.prompt.trim().length < 5 || c.prompt.length > 2000) problems.push(`${where}: prompt must be 5 to 2000 characters`);
    if (typeof c.scoring !== "string" || c.scoring.trim() === "") problems.push(`${where}: scoring expectation is missing`);
    const tool = typeof c.expected_tool === "string" ? byName.get(c.expected_tool) : undefined;
    if (tool === undefined) {
      problems.push(`${where}: expected_tool ${String(c.expected_tool)} is not a tool on this server`);
      continue;
    }
    for (const alt of c.also_acceptable ?? []) if (!byName.has(alt)) problems.push(`${where}: also_acceptable ${alt} is not a tool`);
    if (c.read_only !== tool.read_only) problems.push(`${where}: read_only is ${String(c.read_only)} but ${tool.name} has readOnlyHint ${tool.read_only}`);
    if ((c.widget ?? null) !== tool.widget) problems.push(`${where}: widget ${String(c.widget)} does not match ${tool.name}'s ${String(tool.widget)}`);
    if (c.key_arguments === null || typeof c.key_arguments !== "object") {
      problems.push(`${where}: key_arguments must be an object`);
      continue;
    }
    const properties = tool.input_schema.properties ?? {};
    for (const [name, matcher] of Object.entries(c.key_arguments)) {
      if (!(name in properties)) problems.push(`${where}: ${name} is not an argument of ${tool.name}`);
      const kinds = Object.keys(matcher ?? {});
      if (kinds.length !== 1 || !MATCHER_KINDS.includes(kinds[0] as (typeof MATCHER_KINDS)[number])) problems.push(`${where}: ${name} needs exactly one matcher (${MATCHER_KINDS.join(", ")})`);
    }
  }
  for (const persona of PERSONAS) if (!list.some((c) => (c as EvalCase).persona === persona)) problems.push(`no case for persona ${persona}`);
  if (problems.length > 0) throw new Error(`Eval cases are invalid:\n  - ${problems.join("\n  - ")}`);
  return list as EvalCase[];
}

function matches(matcher: Matcher, has: boolean, value: unknown): boolean {
  if ("present" in matcher) return has;
  if ("absent" in matcher) return !has;
  if (!has) return false;
  if ("equals" in matcher) return typeof matcher.equals === "string" && typeof value === "string" ? value.trim().toLowerCase() === matcher.equals.toLowerCase() : value === matcher.equals;
  if ("contains" in matcher) return typeof value === "string" && value.toLowerCase().includes(matcher.contains.toLowerCase());
  return matcher.anyOf.some((option) => (typeof option === "string" && typeof value === "string" ? value.trim().toLowerCase() === option.toLowerCase() : value === option));
}

/** Scores one case. Pure: the same case and observation always give the same result. */
export function scoreCase(c: EvalCase, observed: Observed, tools: readonly ToolInfo[]): CaseResult {
  const base = { id: c.id, persona: c.persona, expected: c.expected_tool, stopReason: observed.stopReason };
  const failed = (failure: Failure, chosen: string | null = null): CaseResult => ({ ...base, chosen, toolCorrect: false, argScore: 0, args: [], widgetOk: false, passed: false, failure, extraCalls: 0 });
  if (observed.error !== undefined) return failed(observed.error.kind);
  const first = observed.toolCalls[0];
  if (first === undefined) return failed(observed.stopReason === "refusal" ? "refusal" : observed.stopReason === "max_tokens" ? "truncated" : "no_tool");
  const extraCalls = observed.toolCalls.length - 1;
  const toolCorrect = first.name === c.expected_tool || (c.also_acceptable ?? []).includes(first.name);
  if (!toolCorrect) return { ...failed("wrong_tool", first.name), extraCalls };

  // An accepted alternative is checked only on the key arguments it also has.
  const schema = tools.find((t) => t.name === first.name)?.input_schema.properties ?? {};
  const input = first.input !== null && typeof first.input === "object" ? (first.input as Record<string, unknown>) : {};
  const args: ArgCheck[] = Object.entries(c.key_arguments)
    .filter(([name]) => first.name === c.expected_tool || name in schema)
    .map(([name, matcher]) => {
      const has = Object.hasOwn(input, name) && input[name] !== undefined && input[name] !== null;
      return { name, matcher: Object.keys(matcher)[0] as string, ok: matches(matcher, has, input[name]), observedType: has ? (Array.isArray(input[name]) ? "array" : typeof input[name]) : "missing" };
    });
  const argScore = args.length === 0 ? 1 : args.filter((a) => a.ok).length / args.length;
  // The widget is the chosen tool's own; an accepted alternative is not held to the expected tool's widget.
  const widgetOk = first.name !== c.expected_tool || (tools.find((t) => t.name === first.name)?.widget ?? null) === c.widget;
  const failure: Failure | null = argScore < 1 ? "wrong_arguments" : !widgetOk ? "wrong_widget" : null;
  return { ...base, chosen: first.name, toolCorrect, argScore, args, widgetOk, passed: failure === null, failure, extraCalls };
}

export interface Summary {
  total: number;
  run: number; // cases that reached the model
  passed: number;
  passRate: number; // passed / run (0 when none ran)
  toolAccuracy: number; // right tool / run
  meanArgScore: number; // over cases with the right tool
  byPersona: Record<string, { run: number; passed: number }>;
  byFailure: Record<string, number>;
}

const NOT_RUN: readonly Failure[] = ["budget_stop", "not_run", "auth_error"];

export function aggregate(results: readonly CaseResult[]): Summary {
  const ran = results.filter((r) => r.failure === null || !NOT_RUN.includes(r.failure));
  const right = ran.filter((r) => r.toolCorrect);
  const byPersona: Summary["byPersona"] = {};
  const byFailure: Summary["byFailure"] = {};
  for (const r of results) {
    if (r.failure !== null) byFailure[r.failure] = (byFailure[r.failure] ?? 0) + 1;
  }
  for (const r of ran) {
    const p = (byPersona[r.persona] ??= { run: 0, passed: 0 });
    p.run += 1;
    if (r.passed) p.passed += 1;
  }
  const ratio = (n: number, d: number) => (d === 0 ? 0 : Math.round((n / d) * 1000) / 1000);
  return {
    total: results.length,
    run: ran.length,
    passed: ran.filter((r) => r.passed).length,
    passRate: ratio(ran.filter((r) => r.passed).length, ran.length),
    toolAccuracy: ratio(right.length, ran.length),
    meanArgScore: ratio(right.reduce((sum, r) => sum + r.argScore, 0), right.length),
    byPersona,
    byFailure,
  };
}

/** Removes anything credential-shaped from a message before it is printed or saved. */
export function redact(text: string): string {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted key]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(/(authorization_token|api[_-]?key|x-api-key|token|password|secret)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1$2[redacted]")
    .replace(/(\w+:\/\/)[^\s/@:]+:[^\s/@]+@/g, "$1[redacted]@")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/g, "$1?[redacted]")
    .slice(0, 300);
}

/** Prices in USD per million tokens. A model not listed must be priced explicitly (evals/run.ts). */
export const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
};

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** Cost of one response. Cache writes are charged at 1.25x input (5-minute cache). */
export function costOf(usage: Usage, price: { input: number; output: number; cacheRead: number }): number {
  const perToken = (perMillion: number) => perMillion / 1_000_000;
  return (
    usage.input_tokens * perToken(price.input) +
    (usage.cache_creation_input_tokens ?? 0) * perToken(price.input * 1.25) +
    (usage.cache_read_input_tokens ?? 0) * perToken(price.cacheRead) +
    usage.output_tokens * perToken(price.output)
  );
}

/** Cumulative spending and call limits. A call is refused BEFORE it is made if it could cross either. */
export class Budget {
  spentUsd = 0;
  calls = 0;
  // Plain fields, not constructor parameter properties: Node runs this file by stripping types,
  // which supports only erasable TypeScript syntax.
  readonly limitUsd: number;
  readonly maxCalls: number;
  constructor(limitUsd: number, maxCalls: number) {
    if (!(limitUsd > 0) || !Number.isFinite(limitUsd)) throw new Error("Budget: the spending limit must be a positive number of USD.");
    if (!Number.isInteger(maxCalls) || maxCalls < 1) throw new Error("Budget: the call limit must be a whole number of at least 1.");
    this.limitUsd = limitUsd;
    this.maxCalls = maxCalls;
  }
  /** worstCaseUsd: the most the next call could cost (its input estimate plus max_tokens of output). */
  allows(worstCaseUsd: number): boolean {
    return this.calls < this.maxCalls && this.spentUsd + worstCaseUsd <= this.limitUsd;
  }
  record(costUsd: number): void {
    this.calls += 1;
    this.spentUsd += costUsd;
  }
}
