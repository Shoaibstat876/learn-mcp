import { env } from "cloudflare:workers";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { createAuth, type CompanyRole } from "./config";
import { countAdmins, d1Memberships, findMemberByEmail, listCompanyMembers, listUserCompanies, memberIdsOf, pendingInvitation } from "./memberships";

// Built once per Worker copy. It keeps no request data: every request reads its user,
// session and company from D1.
if (!env.BETTER_AUTH_SECRET) {
  throw new Error("BETTER_AUTH_SECRET is not set. Put it in .dev.vars locally, or run npx cf workers secrets update BETTER_AUTH_SECRET in your own terminal.");
}

export const memberships = d1Memberships(env.DB);

export const auth = createAuth({
  database: env.DB,
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
  memberships,
  fetchClientMetadataResource,
  rateLimit: env.AUTH_RATE_LIMIT !== "off",
});

// Company administration for the MCP tools. Better Auth's organization endpoints expect a signed-in
// browser session, not the connector's OAuth token, so the tools write through Better Auth's own
// database adapter instead. Every function takes the company from the caller's tenant (the tools
// check the admin role first); none takes it from tool input.

/** One company's members, for the admin-only list_company_members tool. */
export const companyMembers = (orgId: string) => listCompanyMembers(env.DB, orgId);
/** Step 15: the company's current members' user ids, for delivering an event. */
export const companyMemberIds = (orgId: string) => memberIdsOf(env.DB, orgId);

/** The caller's own companies, for list_my_companies. */
export const userCompanies = (userId: string, currentOrgId: string) => listUserCompanies(env.DB, userId, currentOrgId);

/** How long an invitation stays open. */
export const INVITATION_DAYS = 7;

export type InviteOutcome =
  | { kind: "invited"; invitationId: string; expiresAt: string }
  | { kind: "already_member" }
  | { kind: "already_invited"; invitationId: string };

/** Creates a pending invitation for `email` to the caller's company, with `role`. */
export async function inviteToCompany(orgId: string, inviterId: string, email: string, role: CompanyRole): Promise<InviteOutcome> {
  if ((await findMemberByEmail(env.DB, orgId, email)) !== null) return { kind: "already_member" };
  const existing = await pendingInvitation(env.DB, orgId, email);
  if (existing !== null) return { kind: "already_invited", invitationId: existing.id };
  const { adapter } = await auth.$context;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  const invitation = await adapter.create<Record<string, unknown>, { id: string }>({
    model: "invitation",
    data: { organizationId: orgId, email: email.toLowerCase(), role, status: "pending", expiresAt, createdAt: now, inviterId },
  });
  return { kind: "invited", invitationId: invitation.id, expiresAt: expiresAt.toISOString() };
}

export type RemoveOutcome = { kind: "removed" } | { kind: "not_member" } | { kind: "self" } | { kind: "last_admin" } | { kind: "changed" };

/** Step 16: the membership `email` has in the company now (its member row id), or null. */
export async function memberIdByEmail(orgId: string, email: string): Promise<string | null> {
  return (await findMemberByEmail(env.DB, orgId, email))?.memberId ?? null;
}

/**
 * Removes `email` from the caller's company. Their next call with any token is refused.
 * Step 16: with `expectedMemberId`, only that exact membership (the one the user confirmed): if the
 * email now belongs to another membership, or to none, nothing is removed ("changed").
 */
export async function removeFromCompany(orgId: string, callerId: string, email: string, expectedMemberId?: string | null): Promise<RemoveOutcome> {
  const member = await findMemberByEmail(env.DB, orgId, email);
  if (expectedMemberId !== undefined && (member?.memberId ?? null) !== expectedMemberId) return { kind: "changed" };
  if (member === null) return { kind: "not_member" };
  // An admin cannot remove themselves here, so a company can never lose its last admin by mistake.
  if (member.userId === callerId) return { kind: "self" };
  if (member.role === "admin" && (await countAdmins(env.DB, orgId)) <= 1) return { kind: "last_admin" };
  const { adapter } = await auth.$context;
  await adapter.delete({
    model: "member",
    where: [
      { field: "id", value: member.memberId },
      { field: "organizationId", value: orgId },
    ],
  });
  return { kind: "removed" };
}
