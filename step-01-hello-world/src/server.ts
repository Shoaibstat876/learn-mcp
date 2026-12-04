import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTime } from "./tools/get-time";
import { registerGreet } from "./tools/greet";

// The factory the handler calls once per request. Nothing it creates outlives that request.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });
  registerGreet(server);
  registerGetTime(server);
  return server;
}
