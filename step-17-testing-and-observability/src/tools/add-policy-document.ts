import { writeLimitError } from "../state/rate-limit";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { DELETE_PASSAGES_SQL, DOCUMENT_EXISTS_SQL, INSERT_PASSAGES_SQL, LOCK_DOCUMENT_SQL, UPSERT_DOCUMENT_SQL } from "../db/policies";
import { databaseUnavailable, forTenant } from "../db/tenant-db";
import { embeddingUnavailable, workerEmbedder } from "../search/embedder.ts";
import { DOCUMENT_ID, DocumentError, MAX_DOCUMENT_CHARS, MAX_PASSAGES, splitDocument } from "../search/passages.ts";
import { toPgVector } from "../search/vectors.ts";
import type { Tenant } from "../tenant";
import { ApprovalPendingFields, ConfirmationArgument, confirmOrAsk, shown } from "../security/confirmations";

// add_policy_document (step 08, admins only): splits a document into one passage per rule,
// embeds every passage through the Worker's AI binding, then replaces the previous version of
// that document for the caller's company in ONE transaction: delete the old passages, create or
// bump the document, insert the new passages. A failure anywhere leaves the old version intact.
// The role is the one read from D1 on THIS request, so a demoted admin is refused at once.

const Input = z.object({
  document_id: z
    .string()
    .trim()
    .regex(DOCUMENT_ID, "Use a short slug: lowercase letters, digits and hyphens, e.g. delivery-rules.")
    .describe("A short slug that citations will name, e.g. delivery-rules. Using an existing one replaces that document."),
  title: z.string().trim().min(1).max(120).describe("The document's title, e.g. 'Delivery rules'."),
  text: z
    .string()
    .min(1)
    // The splitter repeats this check with a friendlier message; the schema stops huge payloads early.
    .max(MAX_DOCUMENT_CHARS, `A document may have at most ${MAX_DOCUMENT_CHARS} characters. Split it into smaller documents.`)
    .describe(`The document as plain text, ONE rule per line (numbered rules are fine). Lines starting with # are headings. At most ${MAX_PASSAGES} rules.`),
  confirmation: ConfirmationArgument,
});

const Output = z.object({
  document_id: z.string(),
  title: z.string(),
  // Step 16 (issue #35): version and passages are absent while a browser approval is waiting (nothing saved yet).
  version: z.number().int().optional().describe("1 for a new document; higher when it replaced an older version."),
  passages: z.number().int().optional().describe("Rules stored, one passage each."),
  replaced: z.boolean(),
  ...ApprovalPendingFields,
});

function problem(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

/** Step 16: the document appeared after the user was asked (or wasn't): nothing is written. */
class ReplaceNotConfirmed extends Error {}

export function registerAddPolicyDocument(server: McpServer, tenant: Tenant, era: "legacy" | "modern" = "modern"): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document (admins only)",
      description:
        "Add a sales policy document to your company, or replace an existing one with the same document_id. The text is " +
        "split into one passage per line (one rule per line), each embedded for search_sales_policy and cited by its " +
        "line number. Replacing removes the old version's rules, so the user confirms a replacement first, in a confirmation form or, in a client that can't show one, on this server's browser approval page (then call again with the same arguments and the returned confirmation token). Never approve on the user's behalf (adding a new " +
        "document needs no confirmation). Only company admins may use it; it affects only your company.",
      inputSchema: Input,
      outputSchema: Output,
      // Destructive: replacing a document deletes the previous version's passages.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { document_id, title, text } = args;
      const limited = await writeLimitError(tenant);
      if (limited !== null) return limited;
      if (tenant.role !== "admin") {
        return problem("403 Forbidden: only company admins can add or replace policy documents. Your role in this company is member. Ask an admin.");
      }
      let passages;
      try {
        ({ passages } = splitDocument(text));
      } catch (error) {
        if (error instanceof DocumentError) return problem(`The document was not saved: ${error.message}`);
        throw error;
      }
      // Step 16: replacing deletes the old rules, so it needs a sealed confirmation; a new document doesn't.
      // Bound to the version being replaced, so a version someone saved after the user agreed is not replaced unseen.
      let currentVersion: number | null;
      try {
        currentVersion = await forTenant(tenant, "read", async (db) => {
          const row = (await db.query<{ version: number }>(DOCUMENT_EXISTS_SQL, [tenant.orgId, document_id])).rows[0];
          return row === undefined ? null : Number(row.version);
        });
      } catch (error) {
        return databaseUnavailable(error);
      }
      const replaces = currentVersion !== null;
      if (replaces) {
        const confirmed = await confirmOrAsk({
          tenant,
          tool: "add_policy_document",
          args,
          ctx,
          era,
          summary: `Replace your company's existing policy document ${shown(document_id)} with a new version titled ${shown(title)} (${passages.length} rule(s)). The old version's rules are deleted.`,
          bound: { replaces: true, version: currentVersion },
          confirmWord: document_id,
          browserApproval: true,
          unchanged: { document_id, title, replaced: false },
        });
        if (!confirmed.approved) return confirmed.result;
      }
      const embedder = workerEmbedder();
      let vectors: number[][];
      try {
        // Embedded BEFORE the transaction opens: no database connection waits on the model.
        vectors = await embedder.embed(passages.map((p) => p.content));
      } catch (error) {
        return embeddingUnavailable(error);
      }
      let version: number;
      try {
        version = await forTenant(tenant, "write", async (db) => {
          // Locked and re-read: a document created, or a version saved, after the check above is never
          // replaced unconfirmed. Only the version the user confirmed (or none) may be replaced.
          const locked = (await db.query<{ version: number }>(LOCK_DOCUMENT_SQL, [tenant.orgId, document_id])).rows[0];
          if ((locked === undefined ? null : Number(locked.version)) !== currentVersion) throw new ReplaceNotConfirmed();
          await db.query(DELETE_PASSAGES_SQL, [tenant.orgId, document_id]);
          const saved = (await db.query<{ version: number }>(UPSERT_DOCUMENT_SQL, [tenant.orgId, document_id, title, passages.length, tenant.userId])).rows[0];
          if (saved === undefined) throw new Error("document upsert returned no row");
          await db.query(INSERT_PASSAGES_SQL, [
            tenant.orgId,
            document_id,
            passages.map((p) => p.line),
            passages.map((p) => p.content),
            vectors.map(toPgVector),
            embedder.id,
          ]);
          return saved.version;
        });
      } catch (error) {
        if (error instanceof ReplaceNotConfirmed) {
          return problem(`Not confirmed: "${document_id}" was created or changed by someone else just now. Nothing was changed. Call add_policy_document again to be asked to confirm.`);
        }
        return databaseUnavailable(error);
      }
      const replaced = version > 1;
      return {
        content: [
          {
            type: "text",
            text: `${replaced ? "Replaced" : "Added"} "${title}" (${document_id}, version ${version}) with ${passages.length} rule(s). search_sales_policy now cites it by line.`,
          },
        ],
        structuredContent: { document_id, title, version, passages: passages.length, replaced },
      };
    },
  );
}
