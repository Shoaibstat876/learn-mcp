import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant-db";
import type { Tenant } from "../src/tenant";
import { callTool, defaultUser } from "./mcp";
import { refused, seedCompany, withWriteClient } from "./sales-helpers";

// Real Postgres (step-08-test), through the HYPERDRIVE binding as the connector role. This file's
// user has its own company with a copy of the demo sales: 73 orders worth 11059.40.

let tenant: Tenant;
beforeAll(async () => {
  const user = await defaultUser();
  tenant = { userId: user.userId, orgId: user.orgId, role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: "test" };
  await seedCompany(user.orgId);
});

interface Page {
  orders: { order_ref: string; order_date: string; customer: string; order_value: string }[];
  page_size: number;
  next_cursor: string | null;
  matching: { orders: number; revenue: string };
}
async function page(args: Record<string, unknown>): Promise<Page> {
  const response = await callTool("list_orders", args);
  if (response.body.result?.isError || response.body.result === undefined) throw new Error(JSON.stringify(response.body));
  return response.body.result.structuredContent as unknown as Page;
}

describe("list_orders", () => {
  it("pages through all 73 orders, newest first, with no order repeated or skipped", async () => {
    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | undefined;
    let previous = "9999-12-31";
    do {
      const p = await page({ page_size: 20, ...(cursor ? { cursor } : {}) });
      expect(p.matching).toEqual({ orders: 73, revenue: "11059.40" });
      sizes.push(p.orders.length);
      for (const o of p.orders) {
        expect(o.order_date <= previous).toBe(true);
        previous = o.order_date;
        seen.push(o.order_ref);
      }
      cursor = p.next_cursor ?? undefined;
    } while (cursor);
    expect(sizes).toEqual([20, 20, 20, 13]);
    expect(new Set(seen).size).toBe(73);
  });

  it("gives the next cursor in the text as well, so a client that shows the model only text can page on", async () => {
    // Page using ONLY the text content, as a text-only client's model would.
    const refs: string[] = [];
    let args: Record<string, unknown> = { page_size: 30 };
    for (let pageNo = 0; pageNo < 5; pageNo++) {
      const result = (await callTool("list_orders", args)).body.result;
      const text = result?.content[0]?.text ?? "";
      const structured = result?.structuredContent as unknown as Page;
      refs.push(...structured.orders.map((o) => o.order_ref));
      const fromText = /cursor "([A-Za-z0-9_-]+)"/.exec(text)?.[1];
      expect(fromText ?? null).toBe(structured.next_cursor);
      if (fromText === undefined) {
        expect(text).toContain("This is the last page.");
        break;
      }
      args = { page_size: 30, cursor: fromText };
    }
    expect(new Set(refs).size).toBe(73);
  });

  it("filters by customer, product and date, and the summary counts every match", async () => {
    const harbor = await page({ customer: "harbor", page_size: 50 });
    expect(harbor.matching.orders).toBe(12);
    expect(harbor.orders.every((o) => o.customer === "Harbor Mart")).toBe(true);
    expect(harbor.next_cursor).toBeNull();

    const tea = await page({ product: "BLACK TEA", page_size: 5 });
    expect(tea.matching.orders).toBeGreaterThan(5);
    expect(tea.orders).toHaveLength(5);
    expect(tea.next_cursor).not.toBeNull();

    const nobody = await page({ product: "matcha" });
    expect(nobody).toMatchObject({ orders: [], next_cursor: null, matching: { orders: 0, revenue: "0.00" } });

    const q3 = await page({ from: "2026-07-01", to: "2026-09-30", page_size: 50 });
    expect(q3.orders.every((o) => o.order_date >= "2026-07-01" && o.order_date <= "2026-09-30")).toBe(true);
    expect(q3.orders).toHaveLength(q3.matching.orders);
  });

  it("treats % and _ in a filter as plain text, not wildcards", async () => {
    expect((await page({ customer: "%" })).matching.orders).toBe(0);
    expect((await page({ customer: "_" })).matching.orders).toBe(0);
  });

  it("refuses a cursor that is garbage or belongs to other filters, with a clear message", async () => {
    const first = await page({ customer: "harbor", page_size: 5 });
    const reused = await callTool("list_orders", { customer: "sialkot", page_size: 5, cursor: first.next_cursor });
    expect(reused.body.result?.isError).toBe(true);
    expect(reused.body.result?.content[0]?.text).toContain("not valid for these filters");
    expect((await callTool("list_orders", { cursor: "not-a-cursor" })).body.result?.isError).toBe(true);
  });

  it("refuses bad input", async () => {
    for (const args of [{ page_size: 0 }, { page_size: 51 }, { from: "2026-09-30", to: "2026-07-01" }, { customer: "" }]) {
      expect(refused(await callTool("list_orders", args))).toBe(true);
    }
  });
});

describe("get_sales_summary", () => {
  type Summary = { groups: { key: string; orders: number; units: number; revenue: string }[]; truncated: boolean; totals: { orders: number; revenue: string } };
  const summary = async (args: Record<string, unknown>) => (await callTool("get_sales_summary", args)).body.result?.structuredContent as unknown as Summary;

  it("by month: twelve months, oldest first, with the period's totals", async () => {
    const s = await summary({ group_by: "month" });
    expect(s.groups).toHaveLength(12);
    expect(s.groups[0]).toMatchObject({ key: "2025-12", revenue: "777.10" });
    expect(s.totals).toMatchObject({ orders: 73, revenue: "11059.40" });
    expect(s.truncated).toBe(false);
  });

  it("by product and by customer: ranked by revenue, highest first, cut to the limit", async () => {
    const products = await summary({ group_by: "product", limit: 3 });
    expect(products.groups[0]).toEqual({ key: "Black Tea 1kg", orders: expect.any(Number), units: 331, revenue: "2581.80" });
    expect(products.groups).toHaveLength(3);
    expect(products.truncated).toBe(true);
    const customers = await summary({ group_by: "customer" });
    expect(customers.groups[0]).toMatchObject({ key: "Sialkot Super Store (Sialkot)", orders: 9, revenue: "1986.10" });
  });

  it("refuses an unknown grouping", async () => {
    expect(refused(await callTool("get_sales_summary", { group_by: "region" }))).toBe(true);
  });
});

describe("create_order", () => {
  const order = {
    order_ref: "SO-T-1",
    customer: "harbor mart",
    items: [
      { product: "black tea 1kg", quantity: 2 },
      { product: "Matcha Powder 100g", quantity: 1 },
    ],
  };

  it("records the order and its lines in one go, priced at today's catalog price", async () => {
    const response = await callTool("create_order", order);
    expect(response.body.result?.isError).not.toBe(true);
    const created = response.body.result?.structuredContent as { order_ref: string; customer: string; order_date: string; lines: { product: string; unit_price: string; line_total: string }[]; order_value: string };
    const prices = await withWriteClient(async (c) =>
      (await c.query<{ name: string; list_price: string }>("SELECT name, list_price::text FROM public.products WHERE org_id = $1 AND name IN ('Black Tea 1kg', 'Matcha Powder 100g')", [tenant.orgId])).rows,
    );
    const price = Object.fromEntries(prices.map((p) => [p.name, p.list_price]));
    expect(created.customer).toBe("Harbor Mart");
    expect(created.order_date).toBe(new Date().toISOString().slice(0, 10));
    expect(created.lines.map((l) => [l.product, l.unit_price])).toEqual([
      ["Black Tea 1kg", price["Black Tea 1kg"]],
      ["Matcha Powder 100g", "9.50"],
    ]);
    const expectedValue = (Math.round(Number(price["Black Tea 1kg"]) * 100) * 2 + 950) / 100;
    expect(created.order_value).toBe(expectedValue.toFixed(2));

    // It is now the newest order, and the totals include it.
    const first = (await callTool("list_orders", { page_size: 1 })).body.result?.structuredContent as unknown as Page;
    expect(first.orders[0]?.order_ref).toBe("SO-T-1");
    expect(first.matching.orders).toBe(74);
  });

  it("sending the same order again records nothing new (order_ref is the idempotency key)", async () => {
    const again = await callTool("create_order", order);
    expect(again.body.result?.isError).toBe(true);
    expect(again.body.result?.content[0]?.text).toContain("already exists");
    const count = await withWriteClient(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1 AND order_ref = 'SO-T-1'", [tenant.orgId])).rows[0]?.n);
    expect(count).toBe(1);
  });

  it("gives clear, recoverable errors for an unknown customer or product, or a future date, and saves nothing", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ ...order, order_ref: "SO-T-2", customer: "Nobody Ltd" }, "No customer named"],
      [{ ...order, order_ref: "SO-T-3", items: [{ product: "Unicorn Milk", quantity: 1 }] }, "No product named"],
      [{ ...order, order_ref: "SO-T-4", order_date: "2999-01-01" }, "in the future"],
    ];
    for (const [args, message] of cases) {
      const response = await callTool("create_order", args);
      expect(response.body.result?.isError).toBe(true);
      expect(response.body.result?.content[0]?.text).toContain(message);
    }
    const left = await withWriteClient(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1 AND order_ref IN ('SO-T-2', 'SO-T-3', 'SO-T-4')", [tenant.orgId])).rows[0]?.n);
    expect(left).toBe(0);
  });

  it("refuses invalid input before touching the database", async () => {
    const bad: Record<string, unknown>[] = [
      { ...order, order_ref: "bad ref with spaces" },
      { ...order, order_ref: "x".repeat(41) },
      { ...order, items: [] },
      { ...order, items: [{ product: "Black Tea 1kg", quantity: 0 }] },
      { ...order, items: [{ product: "Black Tea 1kg", quantity: 1 }, { product: "black tea 1KG", quantity: 2 }] },
      { ...order, order_date: "2026-02-30" },
      { order_ref: "SO-T-5", items: order.items },
    ];
    for (const args of bad) expect(refused(await callTool("create_order", args))).toBe(true);
  });

  it("is all or nothing: if a line fails after the header was written, the header is rolled back too", async () => {
    const attempt = forTenant(tenant, "write", async (db) => {
      const header = await db.query<{ order_id: number }>(
        "INSERT INTO public.orders (org_id, order_ref, customer_id, order_date) VALUES ($1, 'SO-T-HALF', 1, '2026-12-01') RETURNING order_id",
        [tenant.orgId],
      );
      // quantity 0 breaks the CHECK constraint, as any failing line would.
      await db.query("INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, 1, 0, 1)", [tenant.orgId, header.rows[0]?.order_id]);
    });
    await expect(attempt).rejects.toMatchObject({ code: "23514" });
    const headers = await withWriteClient(async (c) => (await c.query("SELECT 1 FROM public.orders WHERE org_id = $1 AND order_ref = 'SO-T-HALF'", [tenant.orgId])).rowCount);
    expect(headers).toBe(0);
  });
});
