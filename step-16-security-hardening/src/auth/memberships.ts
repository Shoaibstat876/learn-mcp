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

/** Step 15: at most this many members receive one event (the demo companies have a handful). */
export const MAX_EVENT_RECIPIENTS = 500;

/**
 * Step 15: the user ids of a company's CURRENT members, for delivering an event. Read at delivery
 * time, so someone removed since the order was recorded receives nothing. Unknown roles get nothing.
 */
export async function memberIdsOf(db: D1Database, orgId: string): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT "userId" AS user_id, "role" AS role FROM "member" WHERE "organizationId" = ?1 ORDER BY "createdAt" LIMIT ?2')
    .bind(orgId, MAX_EVENT_RECIPIENTS)
    .all<{ user_id: string; role: string }>();
  return results.filter((row) => toCompanyRole(row.role) !== null).map((row) => row.user_id);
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

export interface UserCompany {
  name: string;
  role: CompanyRole;
  /** True for the company this connection was made for. */
  current: boolean;
}

/** The companies one user belongs to (the user always comes from the token). */
export async function listUserCompanies(db: D1Database, userId: string, currentOrgId: string): Promise<UserCompany[]> {
  const { results } = await db
    .prepare(
      'SELECT o."id" AS id, o."name" AS name, m."role" AS role FROM "member" m JOIN "organization" o ON o."id" = m."organizationId" ' +
        'WHERE m."userId" = ?1 ORDER BY o."name" LIMIT ?2',
    )
    .bind(userId, MAX_MEMBERS_LISTED)
    .all<{ id: string; name: string; role: string }>();
  const companies: UserCompany[] = [];
  for (const row of results) {
    const role = toCompanyRole(row.role);
    if (role !== null) companies.push({ name: row.name, role, current: row.id === currentOrgId });
  }
  return companies;
}

/**
 * Step 16: the ids of the companies a user is a member of RIGHT NOW (unknown roles excluded),
 * for the browser approval page: it looks for an approval only in that user's own objects there.
 */
export async function memberOrgIdsOf(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT "organizationId" AS org_id, "role" AS role FROM "member" WHERE "userId" = ?1 LIMIT ?2')
    .bind(userId, MAX_MEMBERS_LISTED)
    .all<{ org_id: string; role: string }>();
  return results.filter((row) => toCompanyRole(row.role) !== null).map((row) => row.org_id);
}

/** One member of one company, found by email (case-insensitive), or null. */
export async function findMemberByEmail(
  db: D1Database,
  orgId: string,
  email: string,
): Promise<{ memberId: string; userId: string; role: CompanyRole | null } | null> {
  const row = await db
    .prepare(
      'SELECT m."id" AS memberId, m."userId" AS userId, m."role" AS role FROM "member" m JOIN "user" u ON u."id" = m."userId" ' +
        'WHERE m."organizationId" = ?1 AND lower(u."email") = lower(?2) LIMIT 1',
    )
    .bind(orgId, email)
    .first<{ memberId: string; userId: string; role: string }>();
  return row === null ? null : { memberId: row.memberId, userId: row.userId, role: toCompanyRole(row.role) };
}

/** How many admins a company has (so the last one can never be removed). */
export async function countAdmins(db: D1Database, orgId: string): Promise<number> {
  const { results } = await db.prepare('SELECT "role" FROM "member" WHERE "organizationId" = ?1').bind(orgId).all<{ role: string }>();
  return results.filter((row) => toCompanyRole(row.role) === "admin").length;
}

/** A pending, unexpired invitation to this company for this email, or null. */
export async function pendingInvitation(db: D1Database, orgId: string, email: string): Promise<{ id: string; role: string } | null> {
  const row = await db
    .prepare(
      'SELECT "id", "role", "expiresAt" FROM "invitation" WHERE "organizationId" = ?1 AND lower("email") = lower(?2) AND "status" = \'pending\' ' +
        'ORDER BY "createdAt" DESC LIMIT 1',
    )
    .bind(orgId, email)
    .first<{ id: string; role: string | null; expiresAt: string | number }>();
  if (row === null || new Date(row.expiresAt).getTime() <= Date.now()) return null;
  return { id: row.id, role: row.role ?? "member" };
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
