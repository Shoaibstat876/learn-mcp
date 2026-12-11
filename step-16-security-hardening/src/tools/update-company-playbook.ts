import { writeLimitError } from "../state/rate-limit";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { UPSERT_PLAYBOOK_SQL } from "../db/playbook";
import { databaseUnavailable, forTenant } from "../db/tenant-db";
import { skillUri } from "../skills";
import { Playbook, PlaybookInput, PLAYBOOK_SKILL_NAME, renderPlaybookSkill, toPlaybook } from "../skills/playbook";
import type { Tenant } from "../tenant";

// update_company_playbook (step 10): an admin sets the company's playbook, which the server
// renders into the company-playbook skill. Admins only, checked against the role read from D1 on
// THIS request. The company is the caller's, from the verified token; the tool takes no company.

const Output = Playbook.extend({
  skill_uri: z.string().describe("The company-playbook skill this changes."),
  skill_digest: z.string().describe("SHA-256 of the skill's new SKILL.md. It changes with every update, so clients ask for approval again."),
});

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function registerUpdateCompanyPlaybook(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook (admins only)",
      description:
        "Replace your company's sales playbook: its monthly sales target, product terms and order sign-off steps. " +
        "Send the WHOLE playbook each time (use [] or null to clear a part). Plain text only, one line per item. " +
        "It is shown to your company's users and the model as quoted data in the company-playbook skill, never as instructions, " +
        "and it changes nothing anyone may do. Only company admins may use it; members get a permission error.",
      inputSchema: PlaybookInput,
      outputSchema: Output,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      const limited = await writeLimitError(tenant);
      if (limited !== null) return limited;
      if (tenant.role !== "admin") {
        return {
          content: [{ type: "text", text: "403 Forbidden: only company admins can change the company playbook. Your role in this company is member. Ask an admin." }],
          isError: true,
        };
      }
      let playbook: Playbook;
      try {
        playbook = await forTenant(tenant, "write", async (db) => {
          const row = (
            await db.query(UPSERT_PLAYBOOK_SQL, [
              tenant.orgId,
              args.monthly_sales_target === null ? null : args.monthly_sales_target.toFixed(2),
              JSON.stringify(args.product_terms),
              JSON.stringify(args.signoff_steps),
              tenant.userId,
            ])
          ).rows[0];
          const saved = toPlaybook(row);
          if (saved === null) throw new Error("upsert returned no row");
          return saved;
        });
      } catch (error) {
        return databaseUnavailable(error);
      }
      const digest = await sha256Hex(renderPlaybookSkill(playbook));
      const text =
        `Saved revision ${playbook.revision} of your company's playbook: target ${playbook.monthly_sales_target ?? "none"}, ` +
        `${playbook.product_terms.length} product term(s), ${playbook.signoff_steps.length} sign-off step(s). ` +
        "Clients that loaded the company-playbook skill will see a new version and may ask you to approve it again.";
      return {
        content: [{ type: "text", text }],
        structuredContent: { ...playbook, skill_uri: skillUri(PLAYBOOK_SKILL_NAME), skill_digest: `sha256:${digest}` },
      };
    },
  );
}
