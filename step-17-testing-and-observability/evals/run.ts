// Step 17: the eval harness. Runs evals/cases.json against a Claude model and scores which tool
// it chooses (evals/scoring.ts). Two paths:
//
//   choice     the model sees this server's tools (evals/tools.json) and picks one; no tool runs
//              and no server is contacted. Cheap, safe, and covers all 30 cases.
//   connector  the Claude API's MCP connector calls the DEPLOYED server itself, with only the
//              read-only tools enabled (READ_ONLY_ALLOWLIST); cases that expect a tool that writes
//              are recorded as not_run, never sent.
//
// Every run costs money, so nothing is sent unless ALL of these are set (otherwise it only prints
// the plan and a worst-case cost, and exits 0; with --run it exits 2 instead):
//   --run                     on the command line
//   EVAL_ALLOW_PAID=yes       the spending authorization
//   EVAL_BUDGET_USD=<n>       the most this run may spend; checked before each call
//   EVAL_MAX_CALLS=<n>        the most calls this run may make
//   ANTHROPIC_API_KEY         a key for a separate eval workspace with its own spend limit, or
//                             EVAL_USE_ANT_PROFILE=yes to use an `ant auth login` profile instead
// The connector path also needs EVAL_MCP_URL (https, ending in /mcp) and EVAL_MCP_TOKEN (the
// eval user's access token for the staging server). Credentials come only from the environment,
// are never printed or saved, and are not Worker bindings.
//
//   npm run evals -- --path choice --label first-pass             # plan only
//   npm run evals -- --path choice --label first-pass --run       # spends, within the limits
//
// No call is retried automatically (maxRetries 0): a failed call is recorded as api_error, an
// authentication failure stops the run. Results go to evals/results/<label>-<path>-<run id>.json
// and .md; a first-pass run is never overwritten by a final one.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  Budget,
  type CaseResult,
  type EvalCase,
  type Observed,
  PRICES,
  type ToolInfo,
  aggregate,
  costOf,
  redact,
  scoreCase,
  validateCases,
} from "./scoring.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * The tools the connector path may call. Each must be read-only on the server (checked against
 * evals/tools.json before any call, and by test/offline/eval-tools.test.ts against the server).
 * A tool missing here is disabled: the connector's default is enabled: false.
 */
export const READ_ONLY_ALLOWLIST = [
  "describe_schema",
  "answer_business_question",
  "compare_designs",
  "list_orders",
  "get_sales_summary",
  "list_company_members",
  "list_my_companies",
  "get_company_settings",
  "search_sales_policy",
  "find_products",
  "open_order_form",
  "view_draft",
  "get_import_status",
  "get_report_status",
  "list_recent_events",
] as const;

export const LABELS = ["first-pass", "final"] as const;
export const PATHS = ["choice", "connector"] as const;
const MAX_TOKENS = 4096;

export interface RunConfig {
  path: (typeof PATHS)[number];
  label: (typeof LABELS)[number];
  model: string;
  effort: "low" | "medium" | "high";
  price: { input: number; output: number; cacheRead: number };
  budgetUsd: number;
  maxCalls: number;
  only: string[] | null;
  mcp: { url: string; token: string } | null;
}

/** Fails if any allowlisted tool is missing or not read-only, so the connector can never write. */
export function checkAllowlist(tools: readonly ToolInfo[]): void {
  for (const name of READ_ONLY_ALLOWLIST) {
    const tool = tools.find((t) => t.name === name);
    if (tool === undefined) throw new Error(`Allowlist: ${name} is not a tool on this server.`);
    if (!tool.read_only) throw new Error(`Allowlist: ${name} is not read-only (readOnlyHint), so the connector path must not enable it.`);
  }
}

/**
 * Reads the run's settings from the command line and environment. Returns either the plan-only
 * reason (nothing will be sent) or a complete, authorized configuration. Never returns a secret
 * in a message.
 */
export function readConfig(argv: string[], env: NodeJS.ProcessEnv): { config: RunConfig; send: boolean; refusal: string | null } {
  const { values } = parseArgs({
    args: argv,
    options: { path: { type: "string", default: "choice" }, label: { type: "string" }, run: { type: "boolean", default: false }, only: { type: "string" } },
    strict: true,
  });
  if (!PATHS.includes(values.path as RunConfig["path"])) throw new Error(`--path must be ${PATHS.join(" or ")}.`);
  if (!LABELS.includes(values.label as RunConfig["label"])) throw new Error(`--label must be ${LABELS.join(" or ")}: first-pass for the run before you change any tool, final for the run after.`);
  const model = env.EVAL_MODEL ?? "claude-opus-5-5";
  const effort = (env.EVAL_EFFORT ?? "medium") as RunConfig["effort"];
  if (!["low", "medium", "high"].includes(effort)) throw new Error("EVAL_EFFORT must be low, medium or high.");
  let price = PRICES[model];
  if (price === undefined) {
    const input = Number(env.EVAL_PRICE_INPUT_PER_MTOK);
    const output = Number(env.EVAL_PRICE_OUTPUT_PER_MTOK);
    if (!(input > 0 && output > 0)) throw new Error(`No price is known for ${model}: set EVAL_PRICE_INPUT_PER_MTOK and EVAL_PRICE_OUTPUT_PER_MTOK, so the budget can be enforced.`);
    price = { input, output, cacheRead: input / 10 };
  }
  const refusals: string[] = [];
  if (env.EVAL_ALLOW_PAID !== "yes") refusals.push("EVAL_ALLOW_PAID=yes is not set (spending authorization)");
  const budgetUsd = Number(env.EVAL_BUDGET_USD);
  const maxCalls = Number(env.EVAL_MAX_CALLS);
  if (!(budgetUsd > 0)) refusals.push("EVAL_BUDGET_USD is not a positive number");
  if (!(Number.isInteger(maxCalls) && maxCalls > 0)) refusals.push("EVAL_MAX_CALLS is not a positive whole number");
  const hasKey = typeof env.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY.length > 0;
  if (!hasKey && env.EVAL_USE_ANT_PROFILE !== "yes") refusals.push("no credential: set ANTHROPIC_API_KEY (an eval workspace key) or EVAL_USE_ANT_PROFILE=yes");
  let mcp: RunConfig["mcp"] = null;
  if (values.path === "connector") {
    const url = env.EVAL_MCP_URL ?? "";
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    if (parsed === null || parsed.protocol !== "https:" || !parsed.pathname.endsWith("/mcp") || parsed.username !== "" || parsed.password !== "" || parsed.search !== "") refusals.push("EVAL_MCP_URL must be an https URL ending in /mcp, with no credentials or query");
    if (!env.EVAL_MCP_TOKEN) refusals.push("EVAL_MCP_TOKEN is not set (the eval user's access token)");
    if (refusals.length === 0) mcp = { url, token: env.EVAL_MCP_TOKEN as string };
  }
  const only = values.only === undefined ? null : values.only.split(",").map((s) => s.trim());
  const config: RunConfig = { path: values.path as RunConfig["path"], label: values.label as RunConfig["label"], model, effort, price, budgetUsd: budgetUsd > 0 ? budgetUsd : 0, maxCalls: maxCalls > 0 ? maxCalls : 0, only, mcp };
  if (!values.run) return { config, send: false, refusal: "plan only: --run was not given" };
  if (refusals.length > 0) return { config, send: false, refusal: `refusing to spend: ${refusals.join("; ")}` };
  return { config, send: true, refusal: null };
}

const PERSONA_TEXT = {
  sales_manager: "The user is a sales manager and an admin of their company.",
  sales_staff: "The user is a member of the sales staff (not an admin) in their company.",
} as const;

export function systemPrompt(c: EvalCase): string {
  return `You are Stockroom's sales assistant, connected to the company's sales server. ${PERSONA_TEXT[c.persona]} Use the server's tools to act on the request.`;
}

/** A deliberately high estimate of one call's cost: input at ~3 characters a token, full max_tokens out. */
export function worstCaseUsd(c: EvalCase, tools: readonly ToolInfo[], price: RunConfig["price"]): number {
  const inputChars = JSON.stringify(tools).length + systemPrompt(c).length + c.prompt.length;
  return costOf({ input_tokens: Math.ceil(inputChars / 3), output_tokens: MAX_TOKENS }, price);
}

/** Reduces an API response to what the scorer needs. Tool results and text are dropped here. */
export function observe(content: readonly { type: string; name?: string; input?: unknown }[], stopReason: string | null): Observed {
  const toolCalls = content.filter((b) => b.type === "tool_use" || b.type === "mcp_tool_use").map((b) => ({ name: String(b.name), input: b.input }));
  return { toolCalls, stopReason };
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

async function main(): Promise<void> {
  const casesPath = join(HERE, "cases.json");
  const toolsPath = join(HERE, "tools.json");
  const tools = (JSON.parse(readFileSync(toolsPath, "utf8")) as { tools: ToolInfo[] }).tools;
  const cases = validateCases(JSON.parse(readFileSync(casesPath, "utf8")), tools);
  checkAllowlist(tools);
  const { config, send, refusal } = readConfig(process.argv.slice(2), process.env);
  const selected = config.only === null ? cases : cases.filter((c) => config.only?.includes(c.id));
  const runnable = config.path === "connector" ? selected.filter((c) => (READ_ONLY_ALLOWLIST as readonly string[]).includes(c.expected_tool)) : selected;
  const ceiling = runnable.reduce((sum, c) => sum + worstCaseUsd(c, tools, config.price), 0);
  console.log(`eval plan: ${config.path} path, ${config.label}, model ${config.model} (effort ${config.effort}), ${runnable.length} of ${selected.length} cases to send`);
  console.log(`worst-case cost if every call used all ${MAX_TOKENS} output tokens: USD ${ceiling.toFixed(2)} (a real run costs far less)`);
  if (!send) {
    console.log(`no API call made: ${refusal}`);
    process.exitCode = process.argv.includes("--run") ? 2 : 0;
    return;
  }

  // Loaded only for a paid run, so the plan and the tests need no SDK or network.
  const { default: Anthropic, AuthenticationError, PermissionDeniedError } = await import("@anthropic-ai/sdk");
  const client = new Anthropic({ maxRetries: 0, timeout: 120_000 });
  const budget = new Budget(config.budgetUsd, config.maxCalls);
  const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
  const startedAt = new Date().toISOString();
  const results: CaseResult[] = [];
  const answeredBy = new Set<string>();
  let stopped: string | null = null;

  for (const c of selected) {
    if (!runnable.includes(c)) {
      results.push(scoreCase(c, { toolCalls: [], stopReason: null, error: { kind: "not_run", message: "a tool that writes is not sent on the connector path" } }, tools));
      continue;
    }
    if (stopped !== null || !budget.allows(worstCaseUsd(c, tools, config.price))) {
      stopped ??= "budget or call limit reached";
      results.push(scoreCase(c, { toolCalls: [], stopReason: null, error: { kind: stopped.startsWith("auth") ? "auth_error" : "budget_stop", message: stopped } }, tools));
      continue;
    }
    try {
      const request = {
        model: config.model,
        max_tokens: MAX_TOKENS,
        output_config: { effort: config.effort },
        system: systemPrompt(c),
        messages: [{ role: "user" as const, content: c.prompt }],
      };
      const response =
        config.path === "choice"
          ? await client.beta.messages.create({ ...request, tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema })) })
          : await client.beta.messages.create({
              ...request,
              betas: ["mcp-client-2025-11-20"],
              mcp_servers: [{ type: "url", url: config.mcp?.url ?? "", name: "stockroom", authorization_token: config.mcp?.token ?? null }],
              tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false }, configs: Object.fromEntries(READ_ONLY_ALLOWLIST.map((n) => [n, { enabled: true }])) }],
            });
      budget.record(costOf(response.usage, config.price));
      answeredBy.add(response.model);
      results.push(scoreCase(c, observe(response.content as { type: string; name?: string; input?: unknown }[], response.stop_reason), tools));
    } catch (error) {
      // Never retried. The call may still have been billed, so a failed call counts against the limit.
      budget.record(0);
      const auth = error instanceof AuthenticationError || error instanceof PermissionDeniedError;
      if (auth) stopped = "auth: the credential was refused";
      results.push(scoreCase(c, { toolCalls: [], stopReason: null, error: { kind: auth ? "auth_error" : "api_error", message: redact(String(error)) } }, tools));
    }
  }

  const summary = aggregate(results);
  const out = {
    synthetic: false,
    runId,
    label: config.label,
    path: config.path,
    model: config.model,
    answeredBy: [...answeredBy],
    effort: config.effort,
    startedAt,
    finishedAt: new Date().toISOString(),
    casesSha256: sha256(casesPath),
    toolsSha256: sha256(toolsPath),
    calls: budget.calls,
    costUsd: Math.round(budget.spentUsd * 10000) / 10000,
    budgetUsd: config.budgetUsd,
    stopped,
    summary,
    results,
  };
  const dir = join(HERE, "results");
  mkdirSync(dir, { recursive: true });
  const base = join(dir, `${config.label}-${config.path}-${runId}`);
  if (existsSync(`${base}.json`)) throw new Error("Refusing to overwrite an existing result.");
  writeFileSync(`${base}.json`, `${JSON.stringify(out, null, 2)}\n`);
  writeFileSync(`${base}.md`, resultTable(out.label, out.path, out.model, summary, results, out.costUsd));
  console.log(`passed ${summary.passed}/${summary.run} run (${summary.total} cases), tool accuracy ${summary.toolAccuracy}, cost USD ${out.costUsd}${stopped ? `, stopped: ${stopped}` : ""}`);
  console.log(`saved ${base}.json and .md`);
}

export function resultTable(label: string, path: string, model: string, summary: ReturnType<typeof aggregate>, results: readonly CaseResult[], costUsd: number): string {
  const rows = results.map((r) => `| ${r.id} | ${r.persona} | ${r.expected} | ${r.chosen ?? "-"} | ${r.argScore.toFixed(2)} | ${r.widgetOk ? "yes" : "no"} | ${r.passed ? "pass" : (r.failure ?? "")} |`);
  return [
    `# Eval results: ${label}, ${path} path`,
    "",
    `Model ${model}. Passed ${summary.passed} of ${summary.run} run (${summary.total} cases). Tool accuracy ${summary.toolAccuracy}, mean argument score ${summary.meanArgScore}. Cost USD ${costUsd}.`,
    "",
    "| Case | Persona | Expected | Chosen | Args | Widget | Result |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(redact(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}
