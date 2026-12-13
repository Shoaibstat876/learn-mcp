import { EXTENSION_ID } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { auditToolCalls, neonAuditSink, recordAudit, type AuditSink } from "./audit/log";
import { auditOperation, stockroomScopeChallenge } from "./auth/scopes";
import { EVENTS_EXTENSION } from "./events/catalog";
import { registerEventMethods } from "./events/protocol";
import { TASKS_EXTENSION } from "./reports/task-view";
import { tenantFrom } from "./tenant";
import { consoleSink, emit, requestRefusedRecord, type LogSink } from "./observability/log";
import { observeToolCalls } from "./observability/tool-calls";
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
import { verifyRequestState } from "./security/confirmations";
import { markUntrustedResults } from "./security/untrusted";

// The factory the handler calls once per request. Nothing it creates outlives that request.
//
// The tenant (user, company and current role) comes from the verified token, through the auth
// info index.ts passes in. Every tool below is bound to it, and every sales tool reaches Neon
// only through forTenant (src/db/tenant-db.ts): Hyperdrive, the connector role, one transaction
// with the company set, and row-level security on every business table.
/** Step 16: what the server needs from outside, so tests can keep audit entries in memory. */
export interface ServerDeps {
  readonly audit: AuditSink;
  /** Step 17: where the structured operational log goes (console.log, so Workers Logs; tests keep lines in memory). */
  readonly log?: LogSink;
}

/** The factory the Worker uses: audit entries go to Neon (public.audit_log). */
export function createServer(ctx: McpRequestContext): McpServer {
  return createServerWith({ audit: neonAuditSink })(ctx);
}

export function createServerWith(deps: ServerDeps): (ctx: McpRequestContext) => McpServer {
  return (ctx) => buildServer(ctx, deps);
}

function buildServer(ctx: McpRequestContext, deps: ServerDeps): McpServer {
  const tenant = tenantFrom(ctx.authInfo);
  // The SDK advertises listChanged: true by default once a tool is registered. This server
  // sends no list-changed notices (see index.ts), so it says so.
  const server = new McpServer(
    { name: "learn-mcp-step-17", version: "0.1.0" },
    {
      // Step 16: every echoed requestState is checked (HMAC, five-minute expiry) BEFORE any handler
      // runs; a tampered or expired one is refused with -32602 (src/security/confirmations.ts).
      requestState: { verify: verifyRequestState },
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
  // Step 16: every tool registered below records one audit entry per call (src/audit/log.ts).
  // This must come before the first registration.
  auditToolCalls(server, tenant, deps.audit);
  // Step 16: results that carry text other people wrote are marked as data (src/security/untrusted.ts).
  // Installed after the audit wrapper, so it wraps outside it: the audit sees the marked result.
  markUntrustedResults(server);
  // Step 17: one structured log line and one span per tool call, and a log line for arguments the
  // SDK refuses (src/observability/tool-calls.ts). Installed last, so it times the tool itself and
  // writes no audit entry of its own.
  const log = deps.log ?? consoleSink;
  observeToolCalls(server, tenant, log);
  registerDescribeSchema(server, tenant);
  registerAnswerBusinessQuestion(server, tenant);
  registerCompareDesigns(server, tenant);
  registerListOrders(server, tenant);
  registerGetSalesSummary(server, tenant);
  registerCreateOrder(server, tenant);
  registerListCompanyMembers(server, tenant);
  registerCompanyTools(server, tenant, ctx.era);
  // Step 08: search by meaning (pgvector on Neon, bge-m3 on Workers AI), under the same tenant rules.
  registerSearchSalesPolicy(server, tenant);
  registerFindProducts(server, tenant);
  registerAddPolicyDocument(server, tenant, ctx.era);
  // Step 09: MCP Apps screens. list_orders and get_sales_summary point to the table and chart;
  // open_order_form points to the form, which records orders through create_order.
  registerOpenOrderForm(server, tenant);
  registerWidgetResources(server);
  // Step 10: Skills over MCP. The shared monthly-sales-review skill plus this company's own
  // company-playbook skill (from Neon), served only to this request's tenant, cached as private.
  registerUpdateCompanyPlaybook(server, tenant, ctx.era);
  registerSkills(server, tenant);
  // Step 11: a draft order built over several messages, kept in the user's UserState Durable
  // Object. Every write tool (these and the earlier ones) first takes a slot from the user's
  // per-minute write limit, counted exactly in that same object.
  registerDraftOrderTools(server, tenant, ctx.era);
  // Step 12: background order imports. bulk_import_orders records the import and puts its rows on
  // the order-imports queue; the Worker's queue consumer (src/index.ts) records them later.
  registerImportTools(server, tenant, ctx.era);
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
  // Step 16: one scope check for every request, before any handler runs: the scope each tool,
  // skill, screen, Tasks and Events method needs (src/auth/scopes.ts). The SDK calls this resolver
  // on both transports. It replaces the SDK's own per-tool resolver, so no tool sets its own
  // scopeChallenge; test/offline/scopes.test.ts pins this behaviour, so an SDK upgrade that
  // changes it fails a test instead of opening the tools.
  // Each refusal is also recorded in the audit log as refused:scope.
  const scopeCheck = stockroomScopeChallenge(tenant.role);
  server.resolveScopeChallenge = async (context) => {
    const challenge = await scopeCheck(context);
    if (challenge !== undefined) {
      const operation = auditOperation(context.request);
      await recordAudit(deps.audit, tenant, operation, "refused:scope");
      emit(log, requestRefusedRecord({ reason: "scope", operation, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, traceId: tenant.traceId }));
    }
    return challenge;
  };
  return server;
}
