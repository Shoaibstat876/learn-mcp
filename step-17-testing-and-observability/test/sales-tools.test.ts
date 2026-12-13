import { beforeAll, describe, expect, it } from "vitest";
import { QUESTION_NAMES } from "../src/db/questions";
import { forTenant } from "../src/db/tenant-db";
import { callTool, defaultUser, mcpRequest } from "./mcp";
import { ask, refused, seedCompany } from "./sales-helpers";

// Real Postgres: the step-17-test Neon branch, reset and migrated before the run. This file's
// signed-in user gets its own company with a copy of the demo sales. The expected numbers were
// worked out from the sample data independently (Phase D anomaly queries on the dev branch).

beforeAll(async () => {
  await seedCompany((await defaultUser()).orgId);
});

describe("the tools and their annotations", () => {
  it("lists twenty-eight tools: thirteen write, and only remove_member, add_policy_document and clear_draft destroy", async () => {
    type Listed = { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean } };
    const response = await mcpRequest<{ tools: Listed[] }>("tools/list");
    const tools = response.body.result?.tools ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document", "add_to_draft", "answer_business_question", "approve_report", "bulk_import_orders", "clear_draft", "compare_designs",
      "create_order", "describe_schema", "find_products", "generate_sales_report", "get_company_settings", "get_import_status", "get_report_status", "get_sales_summary",
      "invite_member", "list_company_members", "list_my_companies", "list_orders", "list_recent_events", "open_order_form", "remove_member", "search_sales_policy",
      "start_sales_report", "submit_draft", "update_company_playbook", "update_company_settings", "view_draft",
    ]);
    // Step 07 adds three writing tools (settings, invite, remove); remove_member is the only destructive one.
    // Step 08 adds add_policy_document, destructive because it replaces a document's previous version.
    // Step 09 adds open_order_form, read-only: the form it shows records an order through create_order.
    // Step 10 adds update_company_playbook: it writes, and it is NOT idempotent, because every call
    // counts the playbook's revision up (and so changes the skill's digest), even with the same text.
    // Step 11 adds the draft tools: view_draft reads; add_to_draft, clear_draft and submit_draft write
    // (the user's own draft, and submit_draft an order). clear_draft destroys the draft; add_to_draft
    // is NOT idempotent (a repeat adds the quantity again); submit_draft is, through the draft's ref.
    // Step 12 adds bulk_import_orders, which writes and is NOT idempotent (every call starts a new
    // import), and get_import_status, which only reads.
    // Step 13 adds start_sales_report, which writes and is NOT idempotent (every call starts a new
    // run), approve_report, which writes and IS idempotent (a second approval of a run has no
    // effect), and get_report_status, which only reads.
    // Step 14 adds generate_sales_report (the same run, as an MCP task): it writes and is NOT idempotent.
    // Step 15 adds list_recent_events, which only reads (the events fallback).
    const WRITES = new Set([
      "create_order", "update_company_settings", "invite_member", "remove_member", "add_policy_document", "update_company_playbook",
      "add_to_draft", "clear_draft", "submit_draft", "bulk_import_orders", "start_sales_report", "approve_report", "generate_sales_report",
    ]);
    // Step 16: the six tools that confirm first are all destructive (SECURITY.md, section 6).
    const DESTRUCTIVE = new Set(["remove_member", "add_policy_document", "clear_draft", "approve_report", "bulk_import_orders", "update_company_playbook"]);
    const NOT_IDEMPOTENT = new Set(["update_company_playbook", "add_to_draft", "bulk_import_orders", "start_sales_report", "generate_sales_report"]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(!WRITES.has(tool.name));
      expect(tool.annotations?.destructiveHint).toBe(DESTRUCTIVE.has(tool.name));
    }
    for (const name of WRITES) expect(tools.find((t) => t.name === name)?.annotations?.idempotentHint).toBe(!NOT_IDEMPOTENT.has(name));
  });
});

describe("describe_schema", () => {
  it("shows the five tables and the flat spreadsheet, with the company in every key and no data", async () => {
    const response = await callTool("describe_schema", {});
    const tables = (response.body.result?.structuredContent as { tables: { table: string; keys: { kind: string; definition: string }[] }[] }).tables;
    expect(tables.map((t) => t.table)).toEqual([
      "public.categories", "public.customers", "public.products", "public.orders", "public.order_items", "staging.flat_sales",
    ]);
    for (const table of tables) {
      for (const key of table.keys.filter((k) => k.kind !== "unique")) expect(key.definition).toMatch(/\(org_id, /);
    }
    // Design only: no customer names or other business rows.
    expect(JSON.stringify(response.body.result)).not.toContain("Harbor Mart");
  });
});

describe("answer_business_question returns the known answers", () => {
  it("answers all ten questions without an error", async () => {
    // In parallel: each call is its own request and connection, as from separate clients.
    const answers = await Promise.all(QUESTION_NAMES.map((question) => ask(question)));
    expect(answers.map((answer) => answer.question)).toEqual([...QUESTION_NAMES]);
  });

  it("average_order_value: 73 orders, 11059.40 revenue, 151.50 per order", async () => {
    expect((await ask("average_order_value")).rows).toEqual([{ orders: 73, revenue: "11059.40", average_order_value: "151.50" }]);
  });

  it("monthly_revenue: twelve months that add up to the total, as YYYY-MM text", async () => {
    const answer = await ask("monthly_revenue");
    expect(answer.rows).toHaveLength(12);
    expect(answer.rows[0]).toEqual({ month: "2025-12", revenue: "777.10" });
    const cents = answer.rows.reduce((sum, row) => sum + Math.round(Number(row.revenue) * 100), 0);
    expect(cents).toBe(1_105_940);
  });

  it("top_products, best_customers and largest_orders rank as expected", async () => {
    expect((await ask("top_products")).rows[0]).toEqual({ product: "Black Tea 1kg", category: "Beverages", units: 331, revenue: "2581.80" });
    const customers = await ask("best_customers");
    expect(customers.rows[0]).toEqual({ customer: "Sialkot Super Store", city: "Sialkot", orders: 9, revenue: "1986.10" });
    // 12 customers, default limit 10.
    expect(customers.row_count).toBe(10);
    expect(customers.truncated).toBe(true);
    expect((await ask("largest_orders")).rows[0]).toMatchObject({ order_ref: "SO-1029", order_date: "2026-04-22", order_value: "455.50" });
  });

  it("uses each customer's one current city (Harbor Mart moved to Hyderabad)", async () => {
    const cities = (await ask("revenue_by_city")).rows;
    expect(cities.find((row) => row.city === "Hyderabad")).toEqual({ city: "Hyderabad", customers: 2, revenue: "1616.40" });
    // Dates are plain text, never shifted (see also test-node/dates-and-identity.test.ts).
    expect((await ask("repeat_customers")).rows[0]).toEqual({ customer: "Harbor Mart", orders: 12, first_order: "2025-12-08", last_order: "2026-11-08" });
  });

  it("finds the product nobody bought (the insert anomaly the flat sheet could not hold)", async () => {
    expect((await ask("unsold_products")).rows).toEqual([{ product: "Matcha Powder 100g", category: "Beverages", list_price: "9.50" }]);
  });

  it("filters by an inclusive date period", async () => {
    const answer = await ask("monthly_revenue", { from: "2026-07-01", to: "2026-09-30" });
    expect(answer.rows.map((row) => row.month)).toEqual(["2026-07", "2026-08", "2026-09"]);
    expect(answer.period).toEqual({ from: "2026-07-01", to: "2026-09-30" });
  });

  it("respects the limit and says when it cut the answer short", async () => {
    const answer = await ask("top_products", { limit: 3 });
    expect(answer.rows).toHaveLength(3);
    expect(answer.truncated).toBe(true);
    expect((await ask("revenue_by_category", { limit: 4 })).truncated).toBe(false);
  });

  it("refuses bad input instead of guessing", async () => {
    const bad: Record<string, unknown>[] = [
      { question: "drop_tables" },
      { question: "SELECT * FROM customers" },
      { question: "top_products", from: "2026-13-01" },
      { question: "top_products", from: "2026-09-30", to: "2026-07-01" },
      { question: "top_products", limit: 0 },
      { question: "top_products", limit: 25 },
    ];
    for (const args of bad) expect(refused(await callTool("answer_business_question", args))).toBe(true);
  });
});

describe("compare_designs", () => {
  it("shows how the flat spreadsheet disagrees with the normalized tables", async () => {
    const response = await callTool("compare_designs", { question: "best_customers" });
    const result = response.body.result?.structuredContent as {
      flat: { rows: { key: string }[]; total: string };
      normalized: { rows: { key: string }[]; total: string };
      differences: string[];
      anomalies: Record<string, unknown>;
    };
    // The flat sheet splits Harbor Mart over two cities; the normalized design has it once.
    expect(result.flat.rows.map((r) => r.key)).toEqual(expect.arrayContaining(["Harbor Mart (Karachi)", "Harbor Mart (Hyderabad)"]));
    expect(result.normalized.rows.filter((r) => r.key.startsWith("Harbor Mart"))).toHaveLength(1);
    expect(result.normalized.total).toBe("11059.40");
    expect(Number(result.flat.total)).toBeLessThan(11059.4);
    expect(result.differences.length).toBeGreaterThan(0);
    expect(result.anomalies).toEqual({
      multi_value_rows: 4,
      customers_with_several_cities: [{ customer: "Harbor Mart", cities: "Hyderabad, Karachi" }],
      products_with_several_categories: [{ product: "Instant Coffee 200g", categories: "Beverages, Drinks" }],
      customers_stored_in_one_row: ["Corner Kiosk"],
    });
  });

  it("shows the stray 'Drinks' category only in the flat design", async () => {
    const response = await callTool("compare_designs", { question: "revenue_by_category" });
    const result = response.body.result?.structuredContent as { flat: { rows: { key: string }[] }; normalized: { rows: { key: string }[] } };
    expect(result.flat.rows.map((r) => r.key)).toContain("Drinks");
    expect(result.normalized.rows.map((r) => r.key)).not.toContain("Drinks");
  });

  it("refuses a question it cannot compare", async () => {
    expect(refused(await callTool("compare_designs", { question: "unsold_products" }))).toBe(true);
  });
});

describe("forTenant: the one way the tools reach the database", () => {
  const tenant = { userId: "u-forTenant", orgId: "org-forTenant", role: "admin" as const, tier: "shared" as const, database: "HYPERDRIVE" as const, requestId: "test" };

  it("runs as the connector role, with the company set for this transaction only and the role's limits", async () => {
    const seen = await forTenant(tenant, "read", async (db) =>
      (await db.query(`SELECT current_user AS role, current_setting('app.tenant_id', true) AS tenant,
         current_setting('transaction_read_only') AS ro, current_setting('statement_timeout') AS timeout`)).rows[0],
    );
    expect(seen).toEqual({ role: "app_connector", tenant: "org-forTenant", ro: "on", timeout: "5s" });
  });

  it("a read transaction refuses writes, even one row-level security would allow", async () => {
    const attempt = forTenant(tenant, "read", (db) =>
      db.query("INSERT INTO public.orders (org_id, order_ref, customer_id, order_date) VALUES ($1, 'X-1', 1, '2026-01-01')", [tenant.orgId]),
    );
    await expect(attempt).rejects.toMatchObject({ code: "25006" }); // read_only_sql_transaction
  });

  it("the connector role cannot delete or update rows, even its own company's", async () => {
    await expect(forTenant(tenant, "write", (db) => db.query("DELETE FROM public.order_items"))).rejects.toMatchObject({ code: "42501" });
    await expect(forTenant(tenant, "write", (db) => db.query("UPDATE public.products SET list_price = 0"))).rejects.toMatchObject({ code: "42501" });
  });
});
