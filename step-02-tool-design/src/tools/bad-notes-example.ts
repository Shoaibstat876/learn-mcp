import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

// ❌ A deliberately badly designed notes tool, kept only for the comparison in TOOL-DESIGN.md.
// It is exported but never registered in server.ts, so no client can ever call it.
// Do not copy it.
export function registerBadNotesTool(server: McpServer): void {
  server.registerTool(
    // Vague name: "notes" matches almost any request and says nothing about what it does.
    "notes",
    {
      // No title, no description and no annotations: the host must assume the worst.
      // A loose schema: any action string and any data, so mistakes are found only at run time.
      // z.any() is the point of this bad example, so the usual "no any" rule is broken on purpose.
      inputSchema: z.object({ action: z.string(), data: z.any() }),
    },
    // A bare "ok" with no id or structured result: the model can't refer to what happened.
    async () => ({ content: [{ type: "text", text: "ok" }] }),
  );
}
