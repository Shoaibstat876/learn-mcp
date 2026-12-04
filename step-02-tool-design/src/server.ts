import { McpServer } from "@modelcontextprotocol/server";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

// The factory the handler calls once per request. Nothing it creates outlives that request;
// the notes themselves live in Workers KV.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "0.1.0" });
  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server);
  registerDeleteNote(server);
  return server;
}
