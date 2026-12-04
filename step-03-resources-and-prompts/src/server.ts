import { McpServer } from "@modelcontextprotocol/server";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/note-resources";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

// The factory the handler calls once per request. Nothing it creates outlives that request;
// the notes themselves live in Workers KV. The same notes are reachable three ways:
// tools (the model picks), resources (the person or app attaches) and a prompt (the person picks).
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "0.1.0" });
  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server);
  registerDeleteNote(server);
  registerNoteResources(server);
  registerSummarizeNotes(server);
  return server;
}
