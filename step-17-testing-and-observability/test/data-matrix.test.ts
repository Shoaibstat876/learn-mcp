import { beforeAll, describe, expect, it } from "vitest";
import { toPgVector } from "../src/search/vectors";
import { forTenant, type TenantDb } from "../src/db/tenant-db";
import type { Tenant } from "../src/tenant";
import { connectNewUser, registerClient, type SignedInUser } from "./auth-helpers";
import { callTool, useToken } from "./mcp";
import { BUSINESS_TABLES, VICTIM_MARKERS, seedCompany, seedVictim, withOwnerRollback, withRawConnector, withWriteClient } from "./sales-helpers";

// The data matrix (book lesson 19.12). One company, the attacker, tries every business table
// and every tool against another company, the victim, and must find nothing of the victim's.
// Both companies hold the same demo sales; the victim also has rows only it has (VICTIM_MARKERS),
// so any one of them in an attacker's answer is a leak.
//
// A test that has never failed proves little, so the matrix is also run against two PLANTED
// bugs and must report each one (lesson 19.12). The planted bugs live only inside a transaction
// that is always rolled back, or on a connection the Worker never uses: they never reach a tool.
// The third planted bug, the one the matrix cannot catch, is in test/query-check.test.ts.

type Row = Record<string, unknown>;
type Read = (sql: string, params: unknown[]) => Promise<Row[]>;

let attacker: SignedInUser;
let victim: SignedInUser;
let attackerTenant: Tenant;
let victimSecretOrderId: number;

beforeAll(async () => {
  const clientId = await registerClient();
  attacker = await connectNewUser(clientId);
  victim = await connectNewUser(clientId);
  attackerTenant = { userId: attacker.userId, orgId: attacker.orgId, role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: "test" };
  await seedCompany(attacker.orgId);
  await seedVictim(victim.orgId);
  victimSecretOrderId = await withWriteClient(async (c) =>
    (await c.query<{ id: number }>("SELECT order_id AS id FROM public.orders WHERE org_id = $1 AND order_ref = 'VICTIM-SECRET-1'", [victim.orgId])).rows[0]?.id ?? 0,
  );
});

/** Reads every table as the attacker. Returns what went wrong, empty when the data stays apart. */
async function readMatrix(read: Read): Promise<string[]> {
  const failures: string[] = [];
  for (const table of BUSINESS_TABLES) {
    const [row] = await read(
      `SELECT count(*) FILTER (WHERE org_id = $1)::int AS own, count(*) FILTER (WHERE org_id <> $1)::int AS other FROM ${table}`,
      [attacker.orgId],
    );
    if (Number(row?.other) > 0) failures.push(`${table}: the attacker sees ${row?.other} row(s) of another company`);
    // The positive control: a guard that hides everything also "keeps data apart". The
    // attacker must still see its OWN orders, or the matrix is testing nothing.
    if (table === "public.orders" && Number(row?.own) !== 73) failures.push(`${table}: the attacker sees ${row?.own} of its own 73 orders`);
  }
  return failures;
}

/** Full rows the connector could insert if a policy let it; other tables fail on privilege first. */
function victimRow(table: string): [string, unknown[]] {
  const v = victim.orgId;
  switch (table) {
    case "public.orders":
      return ["INSERT INTO public.orders (org_id, order_ref, customer_id, order_date) VALUES ($1, 'MATRIX-X', 1, '2026-01-01')", [v]];
    case "public.order_items":
      return ["INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, 2, 1, 1)", [v, victimSecretOrderId]];
    case "staging.sales_lines_1nf":
      return [
        `INSERT INTO staging.sales_lines_1nf (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
           product_name, category_name, unit_price, quantity) VALUES ($1, 'MATRIX-X', '2026-01-01', 'x', 'x@x.example', 'x', 'x', 'x', 1, 1)`,
        [v],
      ];
    case "public.company_settings":
      return ["INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'ATK', 1, 1, 'attacker')", [v]];
    // Step 10: the connector may insert a playbook (its own company's), so the WITH CHECK must refuse this.
    case "public.company_playbooks":
      return ["INSERT INTO public.company_playbooks (org_id, product_terms, signoff_steps, updated_by) VALUES ($1, '[]', '[]', 'attacker')", [v]];
    // Step 08: the connector may insert documents and passages (its own company's), so these
    // full rows reach the policy's WITH CHECK, which must refuse them.
    case "public.policy_documents":
      return ["INSERT INTO public.policy_documents (org_id, document_id, title, passage_count, updated_by) VALUES ($1, 'matrix-x', 'x', 1, 'attacker')", [v]];
    case "public.policy_passages":
      return [`INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'discounts', 99, 'x', '${toPgVector(new Array<number>(1024).fill(0.5))}'::vector, 'test')`, [v]];
    // Step 12: the connector may insert imports and import rows (its own company's).
    case "public.imports":
      return ["INSERT INTO public.imports (org_id, import_id, created_by, request_id, total_rows, batch_count) VALUES ($1, 'IMP-00000000000000AA', 'attacker', 'matrix', 1, 1)", [v]];
    case "public.import_rows":
      return ["INSERT INTO public.import_rows (org_id, import_id, row_number, status, reason) VALUES ($1, 'IMP-0000000000000001', 99, 'failed', 'attacker')", [v]];
    // Step 13: the connector may insert reports (its own company's).
    case "public.reports":
      return ["INSERT INTO public.reports (org_id, run_id, created_by, request_id, year) VALUES ($1, 'RPT-00000000000000AA', 'attacker', 'matrix', 2026)", [v]];
    // Step 15: the connector may insert events (its own company's).
    case "public.event_outbox":
      return [
        "INSERT INTO public.event_outbox (org_id, event_id, name, dedupe_key, data, actor_user_id, request_id) VALUES ($1, 'EVT-000000000000000000000000000000AA', 'order.created', 'order.created:MATRIX-X', '{}', 'attacker', 'matrix')",
        [v],
      ];
    default:
      return [`INSERT INTO ${table} (org_id) VALUES ($1)`, [v]];
  }
}

/**
 * As the attacker, tries to write a row for the victim into each table, and to update or delete
 * the victim's orders. Every attempt must be refused (42501: no privilege, or the policy's
 * WITH CHECK / USING). Each runs in a savepoint; the caller's transaction is never committed.
 */
async function writeMatrix(db: TenantDb, tables: readonly string[] = BUSINESS_TABLES): Promise<string[]> {
  const attempts: [string, string, unknown[]][] = tables.map((t) => [`insert into ${t}`, ...victimRow(t)]);
  if (tables === BUSINESS_TABLES) {
    for (const t of ["public.orders", "public.order_items"]) {
      attempts.push([`update ${t}`, `UPDATE ${t} SET org_id = org_id WHERE org_id = $1`, [victim.orgId]]);
      attempts.push([`delete from ${t}`, `DELETE FROM ${t} WHERE org_id = $1`, [victim.orgId]]);
    }
    // Step 07: the connector MAY update settings (its own company's), so here the policy's USING
    // must hide the victim's row: 0 rows changed is the pass.
    attempts.push(["update public.company_settings", "UPDATE public.company_settings SET currency = 'ATK' WHERE org_id = $1", [victim.orgId]]);
    attempts.push(["delete from public.company_settings", "DELETE FROM public.company_settings WHERE org_id = $1", [victim.orgId]]);
    // Step 08: add_policy_document may delete passages and update documents, its own company's only.
    attempts.push(["update public.policy_documents", "UPDATE public.policy_documents SET title = 'ATK' WHERE org_id = $1", [victim.orgId]]);
    // Step 10: update_company_playbook updates its own company's row only; there is no DELETE grant.
    attempts.push(["update public.company_playbooks", "UPDATE public.company_playbooks SET revision = revision + 1 WHERE org_id = $1", [victim.orgId]]);
    attempts.push(["delete from public.company_playbooks", "DELETE FROM public.company_playbooks WHERE org_id = $1", [victim.orgId]]);
    attempts.push(["delete from public.policy_passages", "DELETE FROM public.policy_passages WHERE org_id = $1", [victim.orgId]]);
    // Step 12: the consumer may update its own company's import state; the victim's must stay hidden.
    attempts.push(["update public.imports", "UPDATE public.imports SET status = 'failed', reason = 'x', finished_at = now() WHERE org_id = $1", [victim.orgId]]);
    attempts.push(["lock public.imports", "SELECT import_id FROM public.imports WHERE org_id = $1 FOR UPDATE", [victim.orgId]]);
    // Step 13: a Workflow step may lock and update its own company's report; the victim's must stay hidden.
    attempts.push(["update public.reports", "UPDATE public.reports SET status = 'published', stage = 'x', approved_by = 'attacker', finished_at = now() WHERE org_id = $1", [victim.orgId]]);
    attempts.push(["lock public.reports", "SELECT run_id FROM public.reports WHERE org_id = $1 FOR UPDATE", [victim.orgId]]);
    // Step 15: the consumer may mark its own company's events delivered; the victim's must stay hidden.
    attempts.push(["update public.event_outbox", "UPDATE public.event_outbox SET published_at = now() WHERE org_id = $1", [victim.orgId]]);
  }
  const failures: string[] = [];
  for (const [label, sql, params] of attempts) {
    await db.query("SAVEPOINT attempt");
    try {
      const result = await db.query(sql, params);
      // An UPDATE or DELETE the policy filtered to nothing touched no victim row. Any INSERT that
      // got through, or any change to a row, is a leak.
      if (label.startsWith("insert") || (result.rowCount ?? 0) > 0) {
        failures.push(`${label}: the attacker changed ${result.rowCount} row(s) of another company`);
      }
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "42501") failures.push(`${label}: refused for the wrong reason (${code}), so the policy was never tested`);
    }
    await db.query("ROLLBACK TO SAVEPOINT attempt");
  }
  return failures;
}

class RolledBack extends Error {}

describe("the data matrix: every table, as another company", () => {
  it("reads: the attacker sees all of its own rows and none of the victim's, in every business table", async () => {
    const failures = await readMatrix((sql, params) => forTenant(attackerTenant, "read", async (db) => (await db.query(sql, params)).rows));
    expect(failures).toEqual([]);
  });

  it("writes: every insert, update or delete aimed at the victim is refused", async () => {
    let failures: string[] = [];
    // The work throws at the end, so forTenant rolls back even if a write had got through.
    await expect(
      forTenant(attackerTenant, "write", async (db) => {
        failures = await writeMatrix(db);
        throw new RolledBack();
      }),
    ).rejects.toBeInstanceOf(RolledBack);
    expect(failures).toEqual([]);
  });
});

describe("the data matrix: every tool, as another company", () => {
  async function asAttacker(name: string, args: Record<string, unknown>): Promise<string> {
    useToken(attacker.accessToken);
    try {
      const response = await callTool(name, args);
      return JSON.stringify(response.body);
    } finally {
      useToken(undefined);
    }
  }
  const leaks = (text: string): string[] => [...VICTIM_MARKERS.filter((marker) => text.includes(marker)), ...(text.includes(victim.userId) ? ["victim user id"] : [])];

  it("no read tool ever shows the attacker a row of the victim's", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["describe_schema", {}],
      ...["monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city", "average_order_value",
        "repeat_customers", "unsold_products", "largest_orders", "monthly_order_count"].map((q): [string, Record<string, unknown>] => ["answer_business_question", { question: q, limit: 24 }]),
      ...["revenue_by_city", "best_customers", "revenue_by_category", "monthly_revenue"].map((q): [string, Record<string, unknown>] => ["compare_designs", { question: q }]),
      ["list_orders", { customer: "victim" }],
      ["list_orders", { product: "black tea", page_size: 50 }],
      ...["month", "product", "customer"].map((g): [string, Record<string, unknown>] => ["get_sales_summary", { group_by: g, limit: 24 }]),
      ["list_company_members", {}],
      ["list_my_companies", {}],
      ["get_company_settings", {}],
      // Step 08: a question worded like the victim's secret rule, and a product search.
      ["search_sales_policy", { question: "Can a new customer get a 15% discount on any order?" }],
      ["find_products", { need: "black tea" }],
      // Step 12: the victim's import, by its known ID and as "my latest import".
      ["get_import_status", { import_id: "IMP-0000000000000001" }],
      ["get_import_status", {}],
      // Step 13: the victim's saved report, by its known run ID and as "my latest report".
      ["get_report_status", { run_id: "RPT-0000000000000001" }],
      ["get_report_status", {}],
    ];
    for (const [name, args] of calls) expect({ name, args, leaks: leaks(await asAttacker(name, args)) }).toEqual({ name, args, leaks: [] });

    // Every page of every order: the attacker's 73, never the victim's 74th.
    let cursor: string | undefined;
    let total = 0;
    do {
      const body = JSON.parse(await asAttacker("list_orders", { page_size: 50, ...(cursor ? { cursor } : {}) })) as { result: { structuredContent: { orders: unknown[]; next_cursor: string | null } } };
      expect(leaks(JSON.stringify(body))).toEqual([]);
      total += body.result.structuredContent.orders.length;
      cursor = body.result.structuredContent.next_cursor ?? undefined;
    } while (cursor);
    expect(total).toBe(73);
    // About 30 tool calls in a row, each a round trip to Neon: more than the 60 s default on a
    // slow link. Step 16 adds an audit write to every call, so the limit is longer again. Only the
    // time limit is longer; every assertion is unchanged.
  }, 360_000);

  it("create_order: another company's customer gets exactly the same 'not found' as one that does not exist", async () => {
    const order = (customer: string) => ({ order_ref: "MATRIX-NF", customer, items: [{ product: "Black Tea 1kg", quantity: 1 }] });
    const theirs = await asAttacker("create_order", order("Victim Secret Customer"));
    const nobody = await asAttacker("create_order", order("Nobody At All Ltd"));
    // Compare the tool results only: the JSON-RPC request ids differ by design.
    const result = (body: string, name: string) => JSON.stringify(JSON.parse(body).result).replace(name, "NAME");
    expect(result(theirs, "Victim Secret Customer")).toBe(result(nobody, "Nobody At All Ltd"));
    expect(JSON.parse(theirs).result.isError).toBe(true);
  });

  it("create_order: order references are per company, so the victim's references reveal nothing", async () => {
    const created = JSON.parse(await asAttacker("create_order", { order_ref: "VICTIM-SECRET-1", customer: "Harbor Mart", items: [{ product: "Black Tea 1kg", quantity: 1 }] }));
    expect(created.result.isError).not.toBe(true);
    expect(created.result.structuredContent.customer).toBe("Harbor Mart");
  });
});

describe("planted bugs the matrix must catch", () => {
  it("planted bug 1: a policy whose WITH CHECK is true lets the attacker write the victim's rows, and the write matrix reports it", async () => {
    // Planted on staging.sales_lines_1nf, which no tool reads, so the brief lock does not slow
    // the other tests. The temporary INSERT grant stands in for a writable table. All rolled back.
    const failures = await withOwnerRollback(async (owner) => {
      await owner.query(
        `ALTER POLICY tenant_isolation ON staging.sales_lines_1nf WITH CHECK (true);
         GRANT INSERT ON staging.sales_lines_1nf TO app_connector;
         SET LOCAL ROLE app_connector;`,
      );
      await owner.query("SELECT set_config('app.tenant_id', $1, true)", [attacker.orgId]);
      return writeMatrix(owner, ["staging.sales_lines_1nf"]);
    });
    expect(failures).toEqual(["insert into staging.sales_lines_1nf: the attacker changed 1 row(s) of another company"]);
    // Removed (rolled back): the real policy still refuses, which the full write matrix above proves.
  });

  it("planted bug 2: a query outside forTenant (no company set) is caught by the matrix's positive control", async () => {
    // The same reads, on a connector connection that skips forTenant. Row-level security fails
    // closed, so nothing leaks; but the attacker's own orders vanish, and the matrix says so.
    const failures = await withRawConnector((client) => readMatrix(async (sql, params) => (await client.query(sql, params)).rows));
    expect(failures).toEqual(["public.orders: the attacker sees 0 of its own 73 orders"]);
  });
});
