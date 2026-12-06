import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { tenantFrom } from "./tenant";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerListCompanyMembers } from "./tools/list-company-members";

// The factory the handler calls once per request. Nothing it creates outlives that request.
// Since step 05 the KV notes are gone; the business data lives in Neon Postgres.
//
// The tenant (user, company and current role) comes from the verified token, through the auth
// info index.ts passes in. Every tool below is bound to it.
export function createServer(ctx: McpRequestContext): McpServer {
  const tenant = tenantFrom(ctx.authInfo);
  // The SDK advertises listChanged: true by default once a tool is registered. This server
  // sends no list-changed notices (see index.ts), so it says so. It has tools only: the note
  // resources and the summarize_notes prompt ended with step 04.
  const server = new McpServer(
    { name: "learn-mcp-step-05", version: "0.1.0" },
    { capabilities: { tools: { listChanged: false } } },
  );
  // Read-only sales tools on Neon. Each runs fixed SQL, scoped to the tenant's company.
  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server, tenant);
  registerCompareDesigns(server, tenant);
  registerListCompanyMembers(server, tenant);
  return server;
}
