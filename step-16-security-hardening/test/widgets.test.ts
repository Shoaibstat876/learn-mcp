import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { connectNewUser, registerClient, type SignedInUser } from "./auth-helpers";
import { callTool, defaultUser, mcpRaw, mcpRequest, useToken } from "./mcp";
import { VICTIM_MARKERS, deleteOrder, seedCompany, seedVictim } from "./sales-helpers";

// Step 09: the three MCP Apps screens. The pages are fixed and public to every signed-in caller;
// everything private reaches them only through tool results, which stay tenant-scoped. So these
// tests check the wiring (resources, _meta.ui links, sandbox rules) and that open_order_form, the
// one new data tool, shows only the caller's own company.

// Step 14 adds the TaskStatus page, shown by generate_sales_report.
const URIS = ["ui://stockroom/orders-table.html", "ui://stockroom/sales-chart.html", "ui://stockroom/order-form.html", "ui://stockroom/task-status.html"];

let victim: SignedInUser;

beforeAll(async () => {
  await seedCompany((await defaultUser()).orgId);
  victim = await connectNewUser(await registerClient());
  await seedVictim(victim.orgId);
});
afterEach(() => useToken(undefined));

type Content = { uri: string; mimeType?: string; text?: string; _meta?: { ui?: { csp?: Record<string, unknown[]>; prefersBorder?: boolean } } };

describe("the ui:// resources", () => {
  it("lists exactly the four pages, with the MCP Apps MIME type", async () => {
    const response = await mcpRequest<{ resources: { uri: string; mimeType?: string }[] }>("resources/list");
    const resources = response.body.result?.resources ?? [];
    expect(resources.map((r) => r.uri).sort()).toEqual([...URIS].sort());
    for (const r of resources) expect(r.mimeType).toBe(RESOURCE_MIME_TYPE);
  });

  it("serves each page self-contained, with an empty CSP (no outside origin at all)", async () => {
    for (const uri of URIS) {
      const response = await mcpRequest<{ contents: Content[] }>("resources/read", { uri });
      const page = response.body.result?.contents?.[0];
      expect(page?.uri).toBe(uri);
      expect(page?.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(page?.text).toMatch(/^<!doctype html>/i);
      expect(page?.text).toContain('<div id="root">');
      expect(page?.text).not.toMatch(/<script[^>]+\bsrc=|<link[^>]+\bhref=/i);
      expect(page?._meta?.ui?.csp).toEqual({ connectDomains: [], resourceDomains: [], frameDomains: [] });
    }
  });

  it("refuses an unknown ui:// page and needs a token like everything else", async () => {
    const unknown = await mcpRequest("resources/read", { uri: "ui://stockroom/../secrets.html" });
    expect(unknown.body.error).toBeDefined();
    useToken(null);
    const anonymous = await mcpRaw("resources/read", { uri: URIS[0] });
    expect(anonymous.status).toBe(401);
    expect(await anonymous.text()).not.toContain("<div id=\"root\">");
  });
});

describe("the tools that show a screen", () => {
  it("link list_orders, get_sales_summary, open_order_form and generate_sales_report to their pages, and no other tool", async () => {
    type Listed = { name: string; _meta?: { ui?: { resourceUri?: string } } };
    const tools = (await mcpRequest<{ tools: Listed[] }>("tools/list")).body.result?.tools ?? [];
    const linked = Object.fromEntries(tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta?.ui?.resourceUri]));
    expect(linked).toEqual({
      list_orders: "ui://stockroom/orders-table.html",
      get_sales_summary: "ui://stockroom/sales-chart.html",
      open_order_form: "ui://stockroom/order-form.html",
      generate_sales_report: "ui://stockroom/task-status.html",
    });
  });

  it("still give a full text answer, for clients that show no screen", async () => {
    const orders = await callTool("list_orders", { page_size: 5 });
    const summary = await callTool("get_sales_summary", { group_by: "month" });
    expect(orders.body.result?.content?.[0]?.text).toMatch(/order/i);
    expect(summary.body.result?.content?.[0]?.text).toMatch(/revenue/i);
    expect(orders.body.result?.structuredContent).toHaveProperty("orders");
    expect(summary.body.result?.structuredContent).toHaveProperty("groups");
  });
});

describe("open_order_form", () => {
  type Form = { customers: { name: string; email: string; city: string }[]; products: { name: string; list_price: string }[]; today: string; truncated: boolean };

  it("fills the form with the caller's own customers and catalog, and lists them in the text too", async () => {
    const response = await callTool("open_order_form", {});
    const form = response.body.result?.structuredContent as Form;
    expect(response.body.result?.isError).toBeFalsy();
    expect(form.customers.length).toBeGreaterThan(0);
    expect(form.products.length).toBeGreaterThan(0);
    expect(form.today).toBe(new Date().toISOString().slice(0, 10));
    for (const p of form.products) expect(p.list_price).toMatch(/^\d+\.\d{2}$/);
    const text = response.body.result?.content?.[0]?.text ?? "";
    expect(text).toContain(form.customers[0]?.name);
    expect(text).toContain("create_order");
  });

  it("never shows another company's customers (the victim sees its own, the caller does not)", async () => {
    const mine = JSON.stringify((await callTool("open_order_form", {})).body);
    expect(VICTIM_MARKERS.filter((m) => mine.includes(m))).toEqual([]);
    useToken(victim.accessToken);
    const theirs = JSON.stringify((await callTool("open_order_form", {})).body);
    expect(theirs).toContain("Victim Secret Customer"); // positive control: the marker is real
  });

  it("ignores a company or user id smuggled into its arguments", async () => {
    const response = await callTool("open_order_form", { org_id: victim.orgId, orgId: victim.orgId, user_id: victim.userId });
    expect(VICTIM_MARKERS.filter((m) => JSON.stringify(response.body).includes(m))).toEqual([]);
  });

  it("refuses a caller with no token", async () => {
    useToken(null);
    expect((await mcpRaw("tools/call", { name: "open_order_form", arguments: {} })).status).toBe(401);
  });

  it("records an order exactly as the form sends it (customer by email), and the server still checks it", async () => {
    const form = (await callTool("open_order_form", {})).body.result?.structuredContent as Form;
    const customer = form.customers[0] as Form["customers"][number];
    const product = form.products[0] as Form["products"][number];
    const ref = `UI-${Date.now().toString(36).toUpperCase()}`;
    const created = await callTool("create_order", { order_ref: ref, customer: customer.email, items: [{ product: product.name, quantity: 2 }] });
    try {
      expect(created.body.result?.isError).toBeFalsy();
      expect(created.body.result?.structuredContent).toMatchObject({ order_ref: ref, customer: customer.name });
      // What the form cannot be trusted to enforce, the server does: another company's customer is refused.
      const smuggled = await callTool("create_order", { order_ref: `${ref}-X`, customer: "victim@secret.example", items: [{ product: product.name, quantity: 1 }] });
      expect(smuggled.body.result?.isError).toBe(true);
      const future = await callTool("create_order", { order_ref: `${ref}-F`, customer: customer.email, order_date: "2999-01-01", items: [{ product: product.name, quantity: 1 }] });
      expect(future.body.result?.isError).toBe(true);
    } finally {
      await deleteOrder((await defaultUser()).orgId, ref);
    }
  });
});
