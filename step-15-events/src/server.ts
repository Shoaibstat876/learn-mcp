import { EXTENSION_ID } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { EVENTS_EXTENSION } from "./events/catalog";
import { registerEventMethods } from "./events/protocol";
import { TASKS_EXTENSION } from "./reports/task-view";
import { tenantFrom } from "./tenant";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompanyTools } from "./tools/company-tools";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDraftOrderTools } from "./tools/draft-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerFindProducts } from "./tools/find-products";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerImportTools } from "./tools/import-tools";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";
import { registerListRecentEvents } from "./tools/list-recent-events";
import { registerOpenOrderForm } from "./tools/open-order-form";
import { registerReportTools } from "./tools/report-tools";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerUpdateCompanyPlaybook } from "./tools/update-company-playbook";
import { registerSkills } from "./skills";
import { registerWidgetResources } from "./widgets/resources";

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
    { name: "learn-mcp-step-15", version: "0.1.0" },
    {
      capabilities: {
        tools: { listChanged: false },
        // Step 09: the screens are fixed resources; their list never changes while connected.
        resources: { listChanged: false },
        // Step 09: says this server offers MCP Apps screens (the standard UI extension).
        // Step 14: and MCP Tasks (tasks/get, tasks/update, tasks/cancel for generate_sales_report).
        // Step 15: and MCP Events (events/list, events/poll), with no list-changed notices.
        extensions: { [EXTENSION_ID]: {}, [TASKS_EXTENSION]: {}, [EVENTS_EXTENSION]: {} },
      },
    },
  );
  registerDescribeSchema(server, tenant);
  registerAnswerBusinessQuestion(server, tenant);
  registerCompareDesigns(server, tenant);
  registerListOrders(server, tenant);
  registerGetSalesSummary(server, tenant);
  registerCreateOrder(server, tenant);
  registerListCompanyMembers(server, tenant);
  registerCompanyTools(server, tenant);
  // Step 08: search by meaning (pgvector on Neon, bge-m3 on Workers AI), under the same tenant rules.
  registerSearchSalesPolicy(server, tenant);
  registerFindProducts(server, tenant);
  registerAddPolicyDocument(server, tenant);
  // Step 09: MCP Apps screens. list_orders and get_sales_summary point to the table and chart;
  // open_order_form points to the form, which records orders through create_order.
  registerOpenOrderForm(server, tenant);
  registerWidgetResources(server);
  // Step 10: Skills over MCP. The shared monthly-sales-review skill plus this company's own
  // company-playbook skill (from Neon), served only to this request's tenant, cached as private.
  registerUpdateCompanyPlaybook(server, tenant);
  registerSkills(server, tenant);
  // Step 11: a draft order built over several messages, kept in the user's UserState Durable
  // Object. Every write tool (these and the earlier ones) first takes a slot from the user's
  // per-minute write limit, counted exactly in that same object.
  registerDraftOrderTools(server, tenant);
  // Step 12: background order imports. bulk_import_orders records the import and puts its rows on
  // the order-imports queue; the Worker's queue consumer (src/index.ts) records them later.
  registerImportTools(server, tenant);
  // Step 13: year-end sales reports as a durable Cloudflare Workflow. start_sales_report starts a
  // run and returns its ID; get_report_status follows it; approve_report sends the approval event
  // the run's publish step waits for.
  // Step 14: generate_sales_report, the same run as an MCP task, plus tasks/get, tasks/update and
  // tasks/cancel. A task handle only for a 2026-07-28 request that declares Tasks, so the factory
  // passes this request's era.
  registerReportTools(server, tenant, ctx.era);
  // Step 15: business events. create_order, submit_draft and the import consumer write them to the
  // outbox in the order's own transaction; the events queue delivers them to subscribed members.
  // events/list and events/poll for clients with the Events extension, list_recent_events for the rest.
  registerEventMethods(server, tenant, ctx.era);
  registerListRecentEvents(server, tenant);
  return server;
}
