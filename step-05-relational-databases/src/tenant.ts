import type { AuthInfo } from "@modelcontextprotocol/server";
import type { JWTPayload } from "jose";
import type { CompanyRole, MembershipLookup } from "./auth/config";

/**
 * Who is calling, for one request: the signed-in user, the company they chose when they
 * connected, and their role there right now. Tools receive it from the server; no tool,
 * resource or prompt ever takes a user or company id as input.
 */
export interface Tenant {
  readonly userId: string;
  readonly orgId: string;
  readonly role: CompanyRole;
}

// Better Auth ids are short and alphanumeric. Rejecting anything else (a ":" in particular)
// means an id can never change the shape of a key or name built from it.
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Builds the tenant from a verified access token, re-reading the membership in D1.
 * Returns null when the token names no company, or the user is no longer a member of it
 * (removed, or the company was deleted), so the request is refused.
 */
export async function resolveTenant(claims: JWTPayload, memberships: MembershipLookup): Promise<Tenant | null> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || !SAFE_ID.test(userId)) return null;
  if (typeof orgId !== "string" || !SAFE_ID.test(orgId)) return null;
  const role = await memberships.roleIn(userId, orgId);
  return role === null ? null : { userId, orgId, role };
}

const TENANT_KEY = "learn-mcp/tenant";

/** Puts the tenant into the SDK's per-request auth info, which the server factory receives. */
export function withTenant(authInfo: Omit<AuthInfo, "extra">, tenant: Tenant): AuthInfo {
  return { ...authInfo, extra: { [TENANT_KEY]: tenant } };
}

/** Reads the tenant back in the server factory. Throws if it is missing: never serve without one. */
export function tenantFrom(authInfo: AuthInfo | undefined): Tenant {
  const tenant = authInfo?.extra?.[TENANT_KEY] as Tenant | undefined;
  if (tenant === undefined) throw new Error("No tenant for this request: /mcp must only be served after authentication.");
  return tenant;
}
