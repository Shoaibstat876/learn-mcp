import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/note-resources";
import { tenantFrom } from "./tenant";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";

// The factory the handler calls once per request. Nothing it creates outlives that request;
// the notes themselves live in Workers KV. The same notes are reachable three ways:
// tools (the model picks), resources (the person or app attaches) and a prompt (the person picks).
//
// The tenant (user, company and current role) comes from the verified token, through the auth
// info index.ts passes in. Every tool, resource and prompt below is bound to it.
export function createServer(ctx: McpRequestContext): McpServer {
  const tenant = tenantFrom(ctx.authInfo);
  // The SDK advertises listChanged: true by default once anything is registered. This server
  // sends no list-changed notices (see index.ts), so it says so, and subscriptions/listen
  // then honours no list-changed request.
  const server = new McpServer(
    { name: "learn-mcp-step-04", version: "0.1.0" },
    {
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        prompts: { listChanged: false },
      },
    },
  );
  registerListNotes(server, tenant);
  registerGetNote(server, tenant);
  registerCreateNote(server, tenant);
  registerDeleteNote(server, tenant);
  registerListCompanyMembers(server, tenant);
  registerNoteResources(server, tenant);
  registerSummarizeNotes(server);
  return server;
}
