// Step 17: evals/tools.json must be exactly what this server lists, because the eval harness offers
// it to the model (choice path) and takes the read-only allowlist and widget checks from it. If a
// tool's name, description, schema, readOnlyHint or widget changes, this fails and names the tools
// that drifted. `npm run evals:snapshot` regenerates the file from this test's output; then review
// the diff, and rerun the first-pass eval only if you mean to compare against it.

import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import snapshotText from "../../evals/tools.json?raw";
import { SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE } from "../../src/auth/scopes";
import { createServerWith } from "../../src/server";
import { withTenant } from "../../src/tenant";

interface SnapshotTool {
  name: string;
  description: string;
  input_schema: unknown;
  read_only: boolean;
  widget: string | null;
}
interface ListedTool {
  name: string;
  description: string;
  inputSchema: unknown;
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
}

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "eval-tools-test", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
};

async function listedTools(): Promise<SnapshotTool[]> {
  const handler = createMcpHandler(createServerWith({ audit: async () => {}, log: () => {} }), { route: "/mcp" });
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/list", Host: "localhost" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
  });
  // An admin with every scope, so the list is the full one an eval user could be offered.
  const who = { userId: "eval-tools", orgId: "org-eval-tools", role: "admin" as const, tier: "shared" as const, database: "HYPERDRIVE" as const, requestId: "eval-tools" };
  const response = await handler.fetch(request, { authInfo: withTenant({ token: "offline-stand-in-token", clientId: "offline", scopes: [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN] }, who) } as Parameters<typeof handler.fetch>[1]);
  const text = await response.text();
  const json = text.trimStart().startsWith("{") ? text : (/^data: (\{.*\})$/m.exec(text)?.[1] ?? "");
  const tools = (JSON.parse(json) as { result: { tools: ListedTool[] } }).result.tools;
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema, read_only: t.annotations?.readOnlyHint === true, widget: t._meta?.ui?.resourceUri ?? null }));
}

describe("evals/tools.json", () => {
  it("matches the server's tools/list exactly (names, descriptions, schemas, read-only flags, widgets)", async () => {
    const live = await listedTools();
    const snapshot = JSON.parse(snapshotText) as { description: string; tools: SnapshotTool[] };
    const drifted = [...new Set([...live, ...snapshot.tools].map((t) => t.name))].filter((name) => {
      const a = live.find((t) => t.name === name);
      const b = snapshot.tools.find((t) => t.name === name);
      return JSON.stringify(a) !== JSON.stringify(b);
    });
    if (drifted.length > 0) {
      // Printed for npm run evals:snapshot (evals/snapshot.ts), in chunks to stay within log line limits.
      const fresh = JSON.stringify({ description: snapshot.description, tools: live });
      for (let i = 0; i < fresh.length; i += 4000) console.log(`EVAL_TOOLS${String(i).padStart(8, "0")}:${fresh.slice(i, i + 4000)}`);
    }
    expect(drifted, "these tools differ from evals/tools.json; run npm run evals:snapshot and review the diff").toEqual([]);
  });
});
