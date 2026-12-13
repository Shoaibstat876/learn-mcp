// The MCP Apps screens (step 09; step 14 adds the TaskStatus screen), served as ui:// resources with the standard MCP Apps
// MIME type. A tool points to one through _meta.ui.resourceUri; the host reads the page, renders
// it in a sandboxed iframe and passes the tool's result to it.
//
// Each page is a fixed, self-contained bundle (scripts and styles inlined; see
// scripts/build-widgets.ts). The pages are the same for every company and user: data only reaches
// them through tool results, which are tenant-scoped like every other tool call. So the resource
// itself holds nothing private.
import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_HTML } from "./bundles.generated";

export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  taskStatus: "ui://stockroom/task-status.html",
} as const;

const PAGES: { uri: string; name: string; description: string; html: string }[] = [
  { uri: WIDGET_URIS.ordersTable, name: "Orders table", description: "A table of your company's orders, with a Load more button.", html: WIDGET_HTML["orders-table"] },
  { uri: WIDGET_URIS.salesChart, name: "Sales chart", description: "A bar chart of revenue by month, product or customer.", html: WIDGET_HTML["sales-chart"] },
  { uri: WIDGET_URIS.orderForm, name: "Order form", description: "A form to record a new order from your customers and catalog.", html: WIDGET_HTML["order-form"] },
  { uri: WIDGET_URIS.taskStatus, name: "Report task status", description: "The progress of a sales report, then the finished report.", html: WIDGET_HTML["task-status"] },
];

// The sandbox rules for every page: no outside origins at all (CSP connect, resource and frame
// lists left empty, which hosts read as "block everything"), and a border from the host.
const UI_META = { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] }, prefersBorder: true } };

export function registerWidgetResources(server: McpServer): void {
  for (const page of PAGES) {
    registerAppResource(server, page.name, page.uri, { description: page.description, mimeType: RESOURCE_MIME_TYPE, _meta: UI_META }, async () => ({
      contents: [{ uri: page.uri, mimeType: RESOURCE_MIME_TYPE, text: page.html, _meta: UI_META }],
    }));
  }
}
