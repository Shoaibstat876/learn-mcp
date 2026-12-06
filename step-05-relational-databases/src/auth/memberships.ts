import type { CompanyRole, MembershipLookup } from "./config";

/**
 * Reads a user's role in a company straight from Better Auth's "member" table in D1.
 * It runs on every authenticated request, so removing someone from a company or changing
 * their role takes effect on their very next call, whatever their token says.
 */
export function d1Memberships(db: D1Database): MembershipLookup {
  return {
    async roleIn(userId: string, orgId: string): Promise<CompanyRole | null> {
      const row = await db
        .prepare('SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2 LIMIT 1')
        .bind(userId, orgId)
        .first<{ role: string }>();
      return row === null ? null : toCompanyRole(row.role);
    },
  };
}

export interface CompanyMember {
  name: string;
  email: string;
  role: CompanyRole;
  joined_at: string;
}

/** At most this many members are returned by one list. */
export const MAX_MEMBERS_LISTED = 100;

/**
 * Lists one company's members. The company id always comes from the caller's tenant, never
 * from tool input. Returns one extra row so the caller can tell the list was cut short.
 */
export async function listCompanyMembers(db: D1Database, orgId: string): Promise<{ members: CompanyMember[]; truncated: boolean }> {
  const { results } = await db
    .prepare(
      'SELECT u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS joined_at ' +
        'FROM "member" m JOIN "user" u ON u."id" = m."userId" ' +
        'WHERE m."organizationId" = ?1 ORDER BY m."createdAt", u."email" LIMIT ?2',
    )
    .bind(orgId, MAX_MEMBERS_LISTED + 1)
    .all<{ name: string; email: string; role: string; joined_at: string | number }>();
  const members: CompanyMember[] = [];
  for (const row of results.slice(0, MAX_MEMBERS_LISTED)) {
    const role = toCompanyRole(row.role);
    if (role === null) continue; // an unknown role grants nothing, so it is not shown as a member
    members.push({ name: row.name, email: row.email, role, joined_at: new Date(row.joined_at).toISOString() });
  }
  return { members, truncated: results.length > MAX_MEMBERS_LISTED };
}

/**
 * Better Auth stores roles as a comma-separated string. "owner" (the organization plugin's
 * default top role) counts as admin; anything we don't recognise counts as no access.
 */
export function toCompanyRole(stored: string): CompanyRole | null {
  const roles = stored.split(",").map((role) => role.trim());
  if (roles.includes("admin") || roles.includes("owner")) return "admin";
  if (roles.includes("member")) return "member";
  return null;
}
