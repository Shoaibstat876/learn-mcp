import { beforeAll, describe, expect, it } from "vitest";
import * as audit from "../src/db/audit";
import * as comparisons from "../src/db/comparisons";
import * as events from "../src/db/events";
import * as imports from "../src/db/imports";
import * as orders from "../src/db/orders";
import * as playbook from "../src/db/playbook";
import * as policies from "../src/db/policies";
import * as questions from "../src/db/questions";
import * as reports from "../src/db/reports";
import * as schema from "../src/db/schema";
import * as settings from "../src/db/settings";
import { forTenant } from "../src/db/tenant-db";
import { testEmbed } from "../src/search/test-embedder";
import { toPgVector } from "../src/search/vectors";
import { seedVictim, withOwnerRollback } from "./sales-helpers";

// The check of the queries themselves (book lesson 19.12).
//
// Row-level security hides a missing "org_id = $1" filter: the query still returns only the
// caller's rows, so the data matrix passes and the bug sits there until someone runs the query
// under a role that skips the policies (a migration, a report, a support script, a future
// "admin" role). Two checks catch it:
//   1. static: every business query in src/db names org_id = $1 (or writes $1 as org_id);
//   2. dynamic: every read query, run as Neon's owner role (BYPASSRLS, so no policy helps),
//      for a company with NO data, must return nothing, while other companies have plenty.
// Planted bug 3 shows the matrix cannot catch such a query, and both checks can.

const BUSINESS_TABLE = /\b(public\.(categories|customers|products|orders|order_items|tenants|company_settings|company_playbooks|policy_documents|policy_passages|imports|import_rows|reports|event_outbox|audit_log)|staging\.\w+)\b/;

/** Every SQL text exported by the modules in src/db, found automatically so none is forgotten. */
function allQueries(): { name: string; sql: string }[] {
  const found: { name: string; sql: string }[] = [];
  const visit = (name: string, value: unknown) => {
    if (typeof value === "string" && /\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(value)) found.push({ name, sql: value });
    else if (value !== null && typeof value === "object") for (const [key, inner] of Object.entries(value)) visit(`${name}.${key}`, inner);
  };
  for (const [moduleName, module] of Object.entries({ audit, comparisons, events, imports, orders, playbook, policies, questions, reports, schema, settings })) {
    for (const [key, value] of Object.entries(module)) visit(`${moduleName}.${key}`, value);
  }
  return found;
}

/** Why a query fails the static rule, or null when it passes. */
function staticViolation(sql: string): string | null {
  if (!BUSINESS_TABLE.test(sql)) return null; // catalog only (describe_schema)
  if (/^\s*INSERT\b/i.test(sql)) {
    return /INSERT INTO \S+ \(org_id,/.test(sql) && /(VALUES \(\$1,|SELECT \$1,)/.test(sql) ? null : "an INSERT that does not write $1 as org_id";
  }
  return /\borg_id = \$1\b/.test(sql) ? null : "no org_id = $1 filter";
}

/** Parameters for a company that has no data: the same shapes the tools pass. */
function paramsFor(sql: string, orgId: string): unknown[] {
  const highest = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
  const period = ["2000-01-01", "2099-12-31"];
  if (/\$2::text\[\]/.test(sql)) return [orgId, ["black tea 1kg", "harbor mart"]];
  // Step 08: searches by meaning take a vector, the embedder and a limit.
  if (/\$2::vector/.test(sql)) return [orgId, toPgVector(testEmbed("a new customer discount")), "test", 3];
  // ...and search by words takes the code terms and a limit.
  if (/plainto_tsquery\('simple', \$2\)/.test(sql)) return [orgId, "1kg", 3];
  // Step 12: an import's rows by number, an import's failed rows with a limit, "my latest import".
  // Step 13: every report query casts its parameters, so nulls fit them all and match nothing;
  // a page's totals take the page's order ids.
  if (/public\.reports\b/.test(sql)) return [orgId, ...new Array<null>(highest - 1).fill(null)];
  // Step 15: every outbox query casts its parameters too; a month's total takes its first day.
  if (/public\.event_outbox\b/.test(sql)) return [orgId, ...new Array<null>(highest - 1).fill(null)];
  // Step 16: a company's newest audit entries take how many to show.
  if (/public\.audit_log\b/.test(sql) && /LIMIT \$2\b/.test(sql)) return [orgId, 50];
  if (highest === 2 && /\$2::date\b/.test(sql)) return [orgId, "2026-01-01"];
  if (/\$2::int\[\]/.test(sql)) return [orgId, [1, 2]];
  if (/\$3::int\[\]/.test(sql)) return [orgId, "IMP-0000000000000001", [1, 2]];
  if (/LIMIT \$3::int/.test(sql)) return [orgId, "IMP-0000000000000001", 10];
  if (/created_by = \$2/.test(sql)) return [orgId, "nobody", null];
  switch (highest) {
    case 1: return [orgId];
    case 2: return [orgId, "Harbor Mart"];
    case 3: return [orgId, ...period];
    case 4: return [orgId, ...period, 50];
    case 5: return [orgId, ...period, null, null];
    case 8: return [orgId, ...period, null, null, null, null, 51];
    default: throw new Error(`no parameters known for a query using $1..$${highest}`);
  }
}

/** True when a result holds nothing: no rows, or one row of zeros, nulls and empty lists. */
function isEmpty(rows: Record<string, unknown>[]): boolean {
  const blank = (v: unknown) => v === null || v === 0 || v === "0" || v === "0.00" || (Array.isArray(v) && v.length === 0);
  return rows.every((row) => Object.values(row).every(blank));
}

const EMPTY_COMPANY = `qc-empty-${crypto.randomUUID().slice(0, 8)}`;
beforeAll(async () => {
  // Another company with plenty of data, besides demo-stockroom and the other test files' ones.
  await seedVictim(`qc-victim-${crypto.randomUUID().slice(0, 8)}`);
});

describe("check 1 (static): every business query filters on the caller's company", () => {
  it("finds the tool queries (so the check is not vacuous)", () => {
    expect(allQueries().length).toBeGreaterThanOrEqual(25);
  });

  it("every one names org_id = $1, or writes $1 as org_id", () => {
    const violations = allQueries().map((q) => ({ name: q.name, why: staticViolation(q.sql) })).filter((v) => v.why !== null);
    expect(violations).toEqual([]);
  });
});

describe("check 2 (dynamic): with row-level security bypassed, a company with no data still gets nothing", () => {
  it("every read query returns nothing for an empty company, run as the BYPASSRLS owner", async () => {
    const reads = allQueries().filter((q) => BUSINESS_TABLE.test(q.sql) && !/^\s*INSERT\b/i.test(q.sql));
    const leaking = await withOwnerRollback(async (owner) => {
      const out: string[] = [];
      for (const q of reads) {
        const rows = (await owner.query(q.sql, paramsFor(q.sql, EMPTY_COMPANY))).rows as Record<string, unknown>[];
        if (!isEmpty(rows)) out.push(q.name);
      }
      return out;
    });
    expect(leaking).toEqual([]);
  });
});

describe("planted bug 3: a tool query with no org_id filter", () => {
  // The bug: someone writes a "recent orders" query and forgets the company filter.
  const PLANTED = `
    SELECT o.order_ref, to_char(o.order_date, 'YYYY-MM-DD') AS order_date
    FROM public.orders AS o
    WHERE o.order_date BETWEEN $1::date AND $2::date
    ORDER BY o.order_date DESC LIMIT $3::int`;
  const args = ["2000-01-01", "2099-12-31", 50];

  it("the data matrix CANNOT catch it: through forTenant, row-level security still hides every other company", async () => {
    const tenant = { userId: "qc-user", orgId: EMPTY_COMPANY, role: "admin" as const, tier: "shared" as const, database: "HYPERDRIVE" as const, requestId: "test" };
    const rows = await forTenant(tenant, "read", async (db) => (await db.query(PLANTED, args)).rows);
    expect(rows).toEqual([]); // looks perfectly safe
  });

  it("check 1 catches it: the static rule reports the missing filter", () => {
    expect(staticViolation(PLANTED)).toBe("no org_id = $1 filter");
  });

  it("check 2 catches it: as a role without row-level security, it returns other companies' orders", async () => {
    const rows = await withOwnerRollback(async (owner) => (await owner.query(PLANTED, args)).rows as Record<string, unknown>[]);
    expect(isEmpty(rows)).toBe(false);
  });
});
