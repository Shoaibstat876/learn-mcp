import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { SCHEMA_SQL } from "../db/schema";
import { databaseUnavailable, forTenant } from "../db/tenant-db";
import type { Tenant } from "../tenant";
import { readLimitError } from "../state/rate-limit";

const Column = z.object({ name: z.string(), type: z.string(), required: z.boolean() });
const Key = z.object({ kind: z.enum(["primary key", "foreign key", "unique"]), definition: z.string() });
const Table = z.object({ table: z.string(), description: z.string(), columns: z.array(Column), keys: z.array(Key) });
const DescribeSchemaOutput = z.object({ tables: z.array(Table) });

// Reads only the catalog, but still through forTenant: every tool uses the one helper.
export function registerDescribeSchema(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Show the sales database design: each table with its columns, primary keys, foreign keys and unique rules. " +
        "Use it to explain how the data is organised (customers, categories, products, orders, order_items) and why, " +
        "or before answering a question about the design. Returns no business data. " +
        "staging.flat_sales is the old spreadsheet, kept only for comparison.",
      inputSchema: z.object({}),
      outputSchema: DescribeSchemaOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      // Step 16: one slot from the user's 120-per-minute read limit first.
      const readLimited = await readLimitError(tenant);
      if (readLimited !== null) return readLimited;
      let tables: z.infer<typeof Table>[];
      try {
        tables = await forTenant(tenant, "read", async (db) => (await db.query<z.infer<typeof Table>>(SCHEMA_SQL)).rows);
      } catch (error) {
        return databaseUnavailable(error);
      }
      const text = tables
        .map((t) => {
          const columns = t.columns.map((c) => `${c.name} ${c.type}${c.required ? "" : " (optional)"}`).join(", ");
          const keys = t.keys.map((k) => `  - ${k.kind}: ${k.definition}`).join("\n");
          return `${t.table}: ${t.description}\n  columns: ${columns}\n${keys}`;
        })
        .join("\n");
      return { content: [{ type: "text", text }], structuredContent: { tables } };
    },
  );
}
