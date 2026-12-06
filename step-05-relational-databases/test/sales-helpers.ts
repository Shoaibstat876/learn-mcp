import { env } from "cloudflare:workers";
import pg from "pg";
import { COPY_STATEMENTS } from "../scripts/seed-sql.ts";
import { callTool, type McpResponse, type ToolResult } from "./mcp";

// Test-only writes to the step-05-test branch (env.DATABASE_URL in tests), over an ordinary
// read-write connection. The tools under test never write: they use READ ONLY transactions.

async function withWriteClient<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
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

/** Gives a synthetic test company its own copy of the demo sales, as scripts/seed-company.ts does. */
export function seedCompany(orgId: string): Promise<void> {
  return withWriteClient(async (client) => {
    for (const [, sql] of COPY_STATEMENTS) await client.query(sql, [orgId]);
  });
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
