import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { tenantFrom } from "./tenant";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompanyTools } from "./tools/company-tools";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";

// The factory the handler calls once per request. Nothing it creates outlives that request.
//
// The tenant (user, company and current role) comes from the verified token, through the auth
// info index.ts passes in. Every tool below is bound to it, and every sales tool reaches Neon
// only through forTenant (src/db/tenant-db.ts): Hyperdrive, the connector role, one transaction
// with the company set, and row-level security on every business table.
export function createServer(ctx: McpRequestContext): McpServer {
  const tenant = tenantFrom(ctx.authInfo);
  // The SDK advertises listChanged: true by default once a tool is registered. This server
  // sends no list-changed notices (see index.ts), so it says so.
  const server = new McpServer(
    { name: "learn-mcp-step-07", version: "0.1.0" },
    { capabilities: { tools: { listChanged: false } } },
  );
  registerDescribeSchema(server, tenant);
  registerAnswerBusinessQuestion(server, tenant);
  registerCompareDesigns(server, tenant);
  registerListOrders(server, tenant);
  registerGetSalesSummary(server, tenant);
  registerCreateOrder(server, tenant);
  registerListCompanyMembers(server, tenant);
  registerCompanyTools(server, tenant);
  return server;
}
