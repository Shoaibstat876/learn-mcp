import { describe, expect, it } from "vitest";
import { BUSINESS_TABLES, withOwnerRollback, withRawConnector } from "./sales-helpers";

// The database's own guarantees, read from the Postgres catalog of the step-16-test branch
// (book lessons 19.8 to 19.10). These hold whatever the Worker's code does.

type Row = Record<string, unknown>;
const ownerQuery = <T extends Row>(sql: string, params: unknown[] = []) => withOwnerRollback(async (c) => (await c.query<T>(sql, params)).rows);

describe("the connector role", () => {
  it("has no BYPASSRLS (the one attribute that would skip every policy), and no other power", async () => {
    const [role] = await ownerQuery("SELECT rolbypassrls, rolsuper, rolreplication, rolcreaterole, rolcreatedb, rolinherit, rolcanlogin FROM pg_roles WHERE rolname = 'app_connector'");
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolreplication: false, rolcreaterole: false, rolcreatedb: false, rolinherit: false, rolcanlogin: true });
  });

  it("is not a member of neon_superuser or any other role", async () => {
    const memberships = await ownerQuery("SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid WHERE m.member = 'app_connector'::regrole");
    expect(memberships).toEqual([]);
  });

  it("cannot change the schema: no CREATE on any schema, and it owns nothing", async () => {
    const [privileges] = await ownerQuery(
      "SELECT has_schema_privilege('app_connector', 'public', 'CREATE') AS public_create, has_schema_privilege('app_connector', 'staging', 'CREATE') AS staging_create",
    );
    expect(privileges).toEqual({ public_create: false, staging_create: false });
    const owned = await ownerQuery("SELECT relname FROM pg_class WHERE relowner = 'app_connector'::regrole");
    expect(owned).toEqual([]);
    await expect(withRawConnector((c) => c.query("CREATE TABLE public.sneaky (id int)"))).rejects.toMatchObject({ code: "42501" });
  });

  it("reads every business table, inserts only orders, order_items, company_settings, company_playbooks, the policy tables, the import tables, reports, the event outbox and the audit log, deletes only passages, and has no table-wide UPDATE", async () => {
    for (const table of BUSINESS_TABLES) {
      const [p] = await ownerQuery(
        `SELECT has_table_privilege('app_connector', $1, 'SELECT') AS s, has_table_privilege('app_connector', $1, 'INSERT') AS i,
                has_table_privilege('app_connector', $1, 'UPDATE') AS u, has_table_privilege('app_connector', $1, 'DELETE') AS d`,
        [table],
      );
      const inserts = ["public.orders", "public.order_items", "public.company_settings", "public.company_playbooks", "public.policy_documents", "public.policy_passages", "public.imports", "public.import_rows", "public.reports", "public.event_outbox", "public.audit_log"];
      // Step 08: add_policy_document replaces a document's passages, so passages alone may be deleted.
      expect({ table, ...p }).toEqual({ table, s: true, i: inserts.includes(table), u: false, d: table === "public.policy_passages" });
    }
  });

  it("may UPDATE only the settings columns of company_settings and company_playbooks, the document columns of policy_documents, an import's state and a report's state, never org_id", async () => {
    const rows = await ownerQuery<{ col: string }>(
      "SELECT table_name || '.' || column_name AS col FROM information_schema.column_privileges WHERE grantee = 'app_connector' AND privilege_type = 'UPDATE' ORDER BY 1",
    );
    expect(rows.map((r) => r.col)).toEqual([
      "company_playbooks.monthly_sales_target", "company_playbooks.product_terms", "company_playbooks.revision", "company_playbooks.signoff_steps", "company_playbooks.updated_at", "company_playbooks.updated_by",
      "company_settings.currency", "company_settings.fiscal_year_start_month", "company_settings.sales_threshold", "company_settings.updated_at", "company_settings.updated_by",
      // Step 15: an event's delivery state moves forward; the event itself never changes.
      "event_outbox.dead_lettered_at", "event_outbox.published_at",
      // Step 12: an import's state moves forward (and the consumer locks the row); nothing else changes.
      "imports.finished_at", "imports.reason", "imports.status",
      "policy_documents.passage_count", "policy_documents.title", "policy_documents.updated_at", "policy_documents.updated_by", "policy_documents.version",
      // Step 13: a report's state moves forward (and a Workflow step locks the row); company, owner, year and id never change.
      // Step 14: and the size confirmation's answer (0012).
      "reports.approved_by", "reports.confirm_state", "reports.finished_at", "reports.reason", "reports.stage", "reports.status", "reports.summary", "reports.updated_at",
    ]);
    for (const table of BUSINESS_TABLES) {
      const [p] = await ownerQuery<{ u: boolean }>("SELECT has_column_privilege('app_connector', $1, 'org_id', 'UPDATE') AS u", [table]);
      expect({ table, u: p?.u }).toEqual({ table, u: false });
    }
  });

  it("cannot read the migration log", async () => {
    await expect(withRawConnector((c) => c.query("SELECT * FROM public.schema_migrations"))).rejects.toMatchObject({ code: "42501" });
  });
});

describe("row-level security on every business table", () => {
  it("every table with an org_id column is in the list, so a new table cannot be forgotten", async () => {
    const tables = await ownerQuery<{ t: string }>(
      "SELECT table_schema || '.' || table_name AS t FROM information_schema.columns WHERE column_name = 'org_id' AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1",
    );
    expect(tables.map((r) => r.t).sort()).toEqual([...BUSINESS_TABLES].sort());
  });

  it("is enabled and FORCED, with exactly one policy for all roles and commands, USING and WITH CHECK on app.tenant_id", async () => {
    const expected = "(org_id = current_setting('app.tenant_id'::text, true))";
    // One owner connection for the whole loop (step 08): fourteen tables at two new TLS
    // connections each took over 60 s from a machine far from Neon. Every assertion is unchanged.
    await withOwnerRollback(async (owner) => {
      const ownerQuery = async (sql: string, params: unknown[]) => (await owner.query<Row>(sql, params)).rows;
      for (const table of BUSINESS_TABLES) {
        const [rls] = await ownerQuery("SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class WHERE oid = $1::regclass", [table]);
        expect({ table, ...rls }).toEqual({ table, enabled: true, forced: true });
        const policies = await ownerQuery(
          "SELECT policyname, permissive, roles::text[] AS roles, cmd, qual, with_check FROM pg_policies WHERE schemaname || '.' || tablename = $1",
          [table],
        );
        expect(policies).toEqual([{ policyname: "tenant_isolation", permissive: "PERMISSIVE", roles: ["public"], cmd: "ALL", qual: expected, with_check: expected }]);
      }
    });
  });

  it("no role may TRUNCATE a business table (TRUNCATE ignores row-level security), not even the owner", async () => {
    for (const table of BUSINESS_TABLES) {
      const [t] = await ownerQuery(
        "SELECT has_table_privilege('app_connector', $1, 'TRUNCATE') AS connector, has_table_privilege(current_user, $1, 'TRUNCATE') AS owner",
        [table],
      );
      expect({ table, ...t }).toEqual({ table, connector: false, owner: false });
    }
  });

  it("with no company set, the connector sees no rows at all (fails closed)", async () => {
    for (const table of BUSINESS_TABLES) {
      const count = await withRawConnector(async (c) => (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n);
      expect({ table, count }).toEqual({ table, count: 0 });
    }
  });
});

describe("the gaps row-level security does not cover (lesson 19.10)", () => {
  it("the connector can run no SECURITY DEFINER function outside the system catalog", async () => {
    const functions = await ownerQuery(
      `SELECT n.nspname || '.' || p.proname AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND has_function_privilege('app_connector', p.oid, 'EXECUTE')`,
    );
    expect(functions).toEqual([]);
  });

  it("the connector can read no view unless it is security_invoker, and no materialized view", async () => {
    const views = await ownerQuery(
      `SELECT n.nspname || '.' || c.relname AS v, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND has_table_privilege('app_connector', c.oid, 'SELECT')
          AND (c.relkind = 'm' OR NOT coalesce('security_invoker=true' = ANY (c.reloptions), false))`,
    );
    expect(views).toEqual([]);
  });

  it("Neon's owner role DOES have BYPASSRLS, which is why the Worker never uses it", async () => {
    // A fact about Neon, recorded so nobody points the Worker at the owner role by mistake:
    // FORCE ROW LEVEL SECURITY does not stop a BYPASSRLS role.
    const [owner] = await ownerQuery("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user");
    expect(owner).toEqual({ rolbypassrls: true });
  });
});
