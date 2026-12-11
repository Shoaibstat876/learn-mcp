import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import type { AuditEntry, AuditSink } from "../../src/audit/log";
import { SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE, TOOL_SCOPES } from "../../src/auth/scopes";
import { createServerWith } from "../../src/server";
import { withTenant, type Tenant } from "../../src/tenant";

// Step 16: strict input validation over every tool (SECURITY.md, section 7.2), with no database.
//
// The schemas come from the server itself (tools/list), so a tool added later is covered too.
// 1. Every input field is bounded: strings by a length, pattern, format or enum; numbers by a
//    range; arrays by a size. 2. For every field, an oversized, out-of-range, malformed or
//    wrong-type value is refused, and so is a call missing a required field, and the tool's own
//    code never runs: the audit wrapper (src/audit/log.ts) records an entry only when it does, so
//    an empty in-memory sink proves there was no side effect.
// STAND-IN: a stand-in admin tenant with every scope, so no refusal other than validation applies.

const MODERN = "2026-07-28";
const admin: Tenant = { userId: "validationAdmin1", orgId: "validationOrg1", role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: "req-validation" };

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  pattern?: string;
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  maxItems?: number;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
};

let nextId = 1;
async function rpc(method: string, params: Record<string, unknown>, sink: AuditSink) {
  const handler = createMcpHandler(createServerWith({ audit: sink }), { route: "/mcp" });
  const meta = {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-16-validation", version: "0.1.0" },
    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  };
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": MODERN, "Mcp-Method": method, Host: "localhost" };
  if (typeof params.name === "string") headers["Mcp-Name"] = params.name;
  const response = await handler.fetch(
    new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: meta } }) }),
    { authInfo: withTenant({ token: "offline-stand-in", clientId: "offline", scopes: [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN] }, admin) } as Parameters<typeof handler.fetch>[1],
  );
  const text = await response.text();
  const data = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? (text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).at(-1) ?? "{}")
    : text || "{}";
  return JSON.parse(data) as { result?: { tools?: { name: string; inputSchema: JsonSchema }[]; isError?: boolean; content?: { text?: string }[] }; error?: { code: number } };
}

const noAudit: AuditSink = async () => undefined;
const tools = async () => (await rpc("tools/list", {}, noAudit)).result?.tools ?? [];

/** The non-null branch of a nullable field (Zod's .nullable() is anyOf [X, null]). */
function main(schema: JsonSchema): JsonSchema {
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches === undefined) return schema;
  const notNull = branches.filter((b) => b.type !== "null");
  return notNull.length === 1 ? (notNull[0] as JsonSchema) : schema;
}
const typeOf = (schema: JsonSchema) => (Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type);

/** Fields with no bound, as "tool.path: what is missing". */
function unbounded(schema: JsonSchema, path: string): string[] {
  const s = main(schema);
  if (s.enum !== undefined || s.const !== undefined) return [];
  switch (typeOf(s)) {
    case "string":
      return s.maxLength !== undefined || s.pattern !== undefined || s.format === "date" || s.format === "email" ? [] : [`${path}: string with no maxLength, pattern or format`];
    case "number":
    case "integer":
      return (s.minimum ?? s.exclusiveMinimum) !== undefined && (s.maximum ?? s.exclusiveMaximum) !== undefined ? [] : [`${path}: number without a full range`];
    case "array":
      return [...(s.maxItems === undefined ? [`${path}: array with no maxItems`] : []), ...(s.items ? unbounded(s.items, `${path}[]`) : [])];
    case "object":
      return Object.entries(s.properties ?? {}).flatMap(([k, v]) => unbounded(v, `${path}.${k}`));
    case "boolean":
      return [];
    default:
      return [`${path}: no type`];
  }
}

/** Bad values for one field, each with what it tests. */
function badValues(schema: JsonSchema): [string, unknown][] {
  const s = main(schema);
  const bad: [string, unknown][] = [];
  const type = typeOf(s);
  if (s.enum !== undefined) bad.push(["not one of the choices", "not-one-of-the-choices"]);
  if (type === "string") {
    bad.push(["wrong type", 12345]);
    if (s.maxLength !== undefined) bad.push(["too long", "x".repeat(s.maxLength + 1)]);
    if ((s.minLength ?? 0) > 0) bad.push(["empty", ""]);
    if (s.pattern !== undefined) bad.push(["malformed", "!! not <valid> ;--"]);
    if (s.format === "date") bad.push(["not a date", "2026-13-45"]);
    if (s.format === "email") bad.push(["not an email", "not-an-email"]);
  }
  if (type === "number" || type === "integer") {
    bad.push(["wrong type", "12"]);
    if (s.maximum !== undefined) bad.push(["above the range", s.maximum + 1]);
    if (s.minimum !== undefined) bad.push(["below the range", s.minimum - 1]);
    if (type === "integer") bad.push(["not a whole number", (s.minimum ?? 0) + 0.5]);
  }
  if (type === "boolean") bad.push(["wrong type", "yes"]);
  if (type === "array") {
    bad.push(["wrong type", "not-a-list"]);
    if (s.maxItems !== undefined) bad.push(["too many items", Array.from({ length: s.maxItems + 1 }, () => ({}))]);
  }
  if (type === "object") bad.push(["wrong type", 7]);
  return bad;
}

/** A value that passes the field, to fill the other required fields of a call. */
function goodValue(schema: JsonSchema): unknown {
  const s = main(schema);
  if (s.enum !== undefined) return s.enum[0];
  switch (typeOf(s)) {
    case "string":
      return s.format === "date" ? "2026-01-15" : s.format === "email" ? "someone@example.com" : "abc-1";
    case "number":
    case "integer":
      return s.minimum ?? 1;
    case "boolean":
      return false;
    case "array":
      return [];
    default:
      return {};
  }
}

describe("every tool's inputs are bounded (from tools/list)", () => {
  it("lists all 28 tools, each with an object input schema", async () => {
    const list = await tools();
    expect(list.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_SCOPES).sort());
    for (const tool of list) expect(tool.inputSchema.type).toBe("object");
  });

  it("no input field is unbounded: strings, numbers and arrays all have limits", async () => {
    const problems = (await tools()).flatMap((t) => unbounded(t.inputSchema, t.name));
    expect(problems).toEqual([]);
  });
});

describe("bad input is refused before the tool's code runs (no side effect)", () => {
  it("for every field of every tool: too long, out of range, malformed, wrong type; and missing required fields", async () => {
    const entries: AuditEntry[] = [];
    const sink: AuditSink = async (_t, entry) => void entries.push(entry);
    const accepted: string[] = [];
    let cases = 0;
    for (const tool of await tools()) {
      const properties = tool.inputSchema.properties ?? {};
      const required = tool.inputSchema.required ?? [];
      const base = Object.fromEntries(required.map((k) => [k, goodValue(properties[k] as JsonSchema)]));
      const attempts: [string, Record<string, unknown>][] = [];
      if (required.length > 0) attempts.push(["missing required fields", {}]);
      for (const [field, schema] of Object.entries(properties)) {
        for (const [what, value] of badValues(schema)) attempts.push([`${field}: ${what}`, { ...base, [field]: value }]);
      }
      for (const [what, args] of attempts) {
        cases += 1;
        const r = await rpc("tools/call", { name: tool.name, arguments: args }, sink);
        const refused = r.error !== undefined || r.result?.isError === true;
        if (!refused) accepted.push(`${tool.name} ${what}`);
      }
    }
    expect(accepted).toEqual([]);
    expect(cases).toBeGreaterThan(100);
    // The audit wrapper runs only when a tool's own code runs: none did.
    expect(entries).toEqual([]);
  });
});
