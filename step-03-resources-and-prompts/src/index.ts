import { createMcpHandler } from "agents/mcp/server";
import { setNotifier } from "./change-notices";
import { createServer } from "./server";

// Built once, when the Worker starts. The handler holds no request data:
// for every request it calls createServer() to build a fresh McpServer,
// so any copy of the Worker can answer any request (the 2026-07-28 spec has no sessions).
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

// Lets create_note and delete_note send notifications/resources/list_changed.
setNotifier(mcpHandler.notify);

export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
