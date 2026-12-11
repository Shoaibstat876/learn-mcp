import { env } from "cloudflare:workers";
import pg from "pg";
import { COPY_STATEMENTS } from "../scripts/seed-sql.ts";
import { testEmbed } from "../src/search/test-embedder";
import { toPgVector } from "../src/search/vectors";
import { callTool, type McpResponse, type ToolResult } from "./mcp";

// Test-only set-up on the step-16-test branch as its OWNER role (env.TEST_OWNER_DATABASE_URL),
// which has BYPASSRLS on Neon. The tools under test never use it: they go through HYPERDRIVE
// as the connector role, under row-level security.

/** Which test database: the shared one, or the dedicated tier's own (stockroom_enterprise). */
export type TestDatabase = "shared" | "enterprise";

function ownerUrl(database: TestDatabase): string {
  return database === "shared" ? env.TEST_OWNER_DATABASE_URL : env.TEST_OWNER_ENTERPRISE_DATABASE_URL;
}

export async function withWriteClient<T>(work: (client: pg.Client) => Promise<T>, database: TestDatabase = "shared"): Promise<T> {
  const client = new pg.Client({ connectionString: ownerUrl(database) });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

/** Runs `work` as the owner in a transaction that is ALWAYS rolled back (for planted bugs). */
export async function withOwnerRollback<T>(work: (client: pg.Client) => Promise<T>, database: TestDatabase = "shared"): Promise<T> {
  const client = new pg.Client({ connectionString: ownerUrl(database) });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    return await work(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end().catch(() => {});
  }
}

/** A connection as the connector role through the HYPERDRIVE binding, with NO company set. */
export async function withRawConnector<T>(work: (client: pg.Client) => Promise<T>, database: TestDatabase = "shared"): Promise<T> {
  const binding = database === "shared" ? env.HYPERDRIVE : env.HYPERDRIVE_ENTERPRISE;
  const client = new pg.Client({ connectionString: binding.connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** The business tables: everything with an org_id column (two added by step 07's 0007, two by step 08's 0008, two by step 12's 0010, one by step 13's 0011, one by step 15's 0013, one by step 16's 0014). */
export const BUSINESS_TABLES = [
  "public.categories", "public.customers", "public.products", "public.orders", "public.order_items",
  "public.tenants", "public.company_settings", "public.policy_documents", "public.policy_passages",
  "public.company_playbooks", "public.imports", "public.import_rows", "public.reports", "public.event_outbox", "public.audit_log",
  "staging.flat_sales", "staging.sales_lines_1nf", "staging.orders_2nf", "staging.products_2nf", "staging.order_lines_2nf",
] as const;

/** Text that exists only in the victim company's data: if a tool ever shows it to another company, that is a leak. */
export const VICTIM_MARKERS = ["Victim Secret Customer", "victim@secret.example", "VICTIM-SECRET-1", "Victimville", "XVV", "424242.42", "VICTIM-SECRET-POLICY", "VICTIM-SECRET-PLAYBOOK", "VICTIM-SECRET-IMPORT", "VICTIM-SECRET-REPORT", "VICTIM-SECRET-EVENT"] as const;

/** Seeds a company and adds rows only it has (in the normalized tables and the old spreadsheet). */
export function seedVictim(orgId: string): Promise<void> {
  return withWriteClient(async (client) => {
    for (const [, sql] of COPY_STATEMENTS) await client.query(sql, [orgId]);
    const customer = await client.query<{ id: number }>(
      "INSERT INTO public.customers (org_id, name, email, city) VALUES ($1, 'Victim Secret Customer', 'victim@secret.example', 'Victimville') RETURNING customer_id AS id",
      [orgId],
    );
    const order = await client.query<{ id: number }>(
      "INSERT INTO public.orders (org_id, order_ref, customer_id, order_date) VALUES ($1, 'VICTIM-SECRET-1', $2, '2026-11-30') RETURNING order_id AS id",
      [orgId, customer.rows[0]?.id],
    );
    await client.query("INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, 1, 999, 1.00)", [orgId, order.rows[0]?.id]);
    await client.query(
      `INSERT INTO staging.flat_sales VALUES ($1, 100000, 'VICTIM-SECRET-1', '2026-11-30', 'Victim Secret Customer',
         'victim@secret.example', 'Victimville', 'Black Tea 1kg', 'Beverages', '1.00', '999')`,
      [orgId],
    );
    // The two step 07 tables too, so every table in the matrix holds a row of the victim's.
    await client.query("INSERT INTO public.tenants (org_id, tier, db_binding) VALUES ($1, 'shared', 'HYPERDRIVE')", [orgId]);
    await client.query(
      "INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'XVV', 7, 424242.42, 'victim')",
      [orgId],
    );
    // Step 08: a policy document and passage only the victim has, written so that a search for
    // discounts would match it closely if it were ever visible to another company.
    await client.query(
      "INSERT INTO public.policy_documents (org_id, document_id, title, passage_count, updated_by) VALUES ($1, 'discounts', 'VICTIM-SECRET-POLICY', 1, 'victim')",
      [orgId],
    );
    const rule = "1. VICTIM-SECRET-POLICY: a new customer may get a 15% discount on any order.";
    await client.query(
      "INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'discounts', 3, $2, $3::vector, 'test')",
      [orgId, rule, toPgVector(testEmbed(rule))],
    );
    // Step 10: a playbook only the victim has, rendered into its company-playbook skill.
    await client.query(
      `INSERT INTO public.company_playbooks (org_id, monthly_sales_target, product_terms, signoff_steps, updated_by)
       VALUES ($1, 424242.42, '["VICTIM-SECRET-PLAYBOOK term"]', '["VICTIM-SECRET-PLAYBOOK sign-off"]', 'victim')`,
      [orgId],
    );
    // Step 12: an import only the victim has, with a failed row whose reason is a marker.
    await client.query(
      "INSERT INTO public.imports (org_id, import_id, created_by, request_id, total_rows, batch_count) VALUES ($1, 'IMP-0000000000000001', 'victim', 'seed', 1, 1)",
      [orgId],
    );
    await client.query(
      "INSERT INTO public.import_rows (org_id, import_id, row_number, status, reason) VALUES ($1, 'IMP-0000000000000001', 1, 'failed', 'VICTIM-SECRET-IMPORT')",
      [orgId],
    );
    // Step 13: a saved report waiting for approval, whose summary holds a marker.
    await client.query(
      `INSERT INTO public.reports (org_id, run_id, created_by, request_id, year, status, stage, summary)
       VALUES ($1, 'RPT-0000000000000001', 'victim', 'seed', 2026, 'awaiting_approval', 'waiting for approval', '{"note": "VICTIM-SECRET-REPORT"}')`,
      [orgId],
    );
    // Step 15: an event only the victim has, whose payload holds a marker.
    await client.query(
      `INSERT INTO public.event_outbox (org_id, event_id, name, dedupe_key, data, actor_user_id, request_id)
       VALUES ($1, 'EVT-00000000000000000000000000000001', 'order.created', 'order.created:VICTIM-SECRET-EVENT',
               '{"order_ref": "VICTIM-SECRET-EVENT", "order_date": "2026-11-30", "customer": "VICTIM-SECRET-EVENT", "total": "999.00", "currency": "XVV"}', 'victim', 'seed')`,
      [orgId],
    );
  });
}

/** Gives a synthetic test company its own copy of the demo sales, as scripts/seed-company.ts does. */
export function seedCompany(orgId: string, database: TestDatabase = "shared"): Promise<void> {
  return withWriteClient(async (client) => {
    for (const [, sql] of COPY_STATEMENTS) await client.query(sql, [orgId]);
  }, database);
}

/**
 * Puts a company on the dedicated tier, as `seed:live -- <orgId> --dedicated` does: its sales go
 * into the enterprise database and a tenants row in the SHARED database points the router there.
 */
export async function seedDedicatedCompany(orgId: string): Promise<void> {
  await seedCompany(orgId, "enterprise");
  await withWriteClient((client) =>
    client.query("INSERT INTO public.tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')", [orgId]),
  );
}

/** Gives a company a settings row of its own (so the matrices have a victim row to look for). */
export async function seedSettings(orgId: string, database: TestDatabase = "shared"): Promise<void> {
  await withWriteClient(
    (client) =>
      client.query(
        "INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'EUR', 4, 777.77, 'seed') ON CONFLICT (org_id) DO NOTHING",
        [orgId],
      ),
    database,
  );
}

/** Deletes one company's largest order, so its answers differ from every other company's. */
export function deleteOrder(orgId: string, orderRef: string): Promise<void> {
  return withWriteClient(async (client) => {
    await client.query(
      "DELETE FROM public.order_items WHERE org_id = $1 AND order_id = (SELECT order_id FROM public.orders WHERE org_id = $1 AND order_ref = $2)",
      [orgId, orderRef],
    );
    await client.query("DELETE FROM public.orders WHERE org_id = $1 AND order_ref = $2", [orgId, orderRef]);
  });
}

export type Row = Record<string, string | number | null>;
export interface Answer {
  question: string;
  period: { from: string; to: string };
  rows: Row[];
  row_count: number;
  truncated: boolean;
}

/** Calls answer_business_question and returns its structured answer, failing on a tool error. */
export async function ask(question: string, extra: Record<string, unknown> = {}): Promise<Answer> {
  const response = await callTool("answer_business_question", { question, ...extra });
  const result = response.body.result;
  if (result === undefined || result.isError) throw new Error(`tool error: ${JSON.stringify(response.body)}`);
  return result.structuredContent as unknown as Answer;
}

/** True when the call was refused, whether as a protocol error or as an isError tool result. */
export function refused(response: McpResponse<ToolResult>): boolean {
  return response.body.error !== undefined || response.body.result?.isError === true;
}
