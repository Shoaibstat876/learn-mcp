import type { AuthInfo } from "@modelcontextprotocol/server";
import type { JWTPayload } from "jose";
import * as z from "zod";
import type { CompanyRole, MembershipLookup } from "./auth/config";

// The tenant module (step 07). Every request resolves ONE tenant context here, from the verified
// token, and every tool, resource and prompt receives it. No tool, resource or prompt ever takes a
// company or user id as input. Later steps name keys, Durable Objects, queue messages, Workflow
// runs, tasks and events only through the helpers below.

/** How a company's data is kept apart (TENANCY.md): shared tables with RLS, or its own database. */
export type Tier = "shared" | "dedicated";

/**
 * The Hyperdrive binding a company's queries go through. A closed list: the tenants table can only
 * name one of these, so a bad row can never point a request at an arbitrary binding.
 */
export const DATABASE_BINDINGS = ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"] as const;
export type DatabaseBinding = (typeof DATABASE_BINDINGS)[number];

/** Where a company's business data lives. Shared tier is the default for every company. */
export interface Placement {
  readonly tier: Tier;
  readonly database: DatabaseBinding;
}
export const SHARED_PLACEMENT: Placement = { tier: "shared", database: "HYPERDRIVE" };

/** Reads a company's placement (src/db/tenant-db.ts implements it over the shared database). */
export interface PlacementLookup {
  placementOf(orgId: string): Promise<Placement>;
}

/**
 * Who is calling, for one request: the signed-in user, the company they chose when they
 * connected, their role there right now, and where that company's data lives.
 */
export interface Tenant extends Placement {
  readonly userId: string;
  readonly orgId: string;
  readonly role: CompanyRole;
  /** One id per request, carried into logs and every tenant envelope. */
  readonly requestId: string;
  /** Step 17: the request's trace and span ids (Workers tracing), when it is traced. Logs and correlation only. */
  readonly traceId?: string;
  readonly spanId?: string;
}

// Better Auth ids are short and alphanumeric. Rejecting anything else (a ":" in particular)
// means an id can never change the shape of a key or name built from it.
export const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Builds the tenant from a verified access token. Membership and role are re-read from D1, so a
 * removed member or a demoted admin loses access on the next call; the placement is read from the
 * shared database. Returns null when the token names no company or the user is no longer a member.
 */
export async function resolveTenant(
  claims: JWTPayload,
  memberships: MembershipLookup,
  placements: PlacementLookup,
  requestId: string = crypto.randomUUID(),
): Promise<Tenant | null> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || !SAFE_ID.test(userId)) return null;
  if (typeof orgId !== "string" || !SAFE_ID.test(orgId)) return null;
  const role = await memberships.roleIn(userId, orgId);
  if (role === null) return null;
  const placement = await placements.placementOf(orgId);
  return { userId, orgId, role, ...placement, requestId };
}

// ---- Tenant-scoped names ---------------------------------------------------------------------

// A key part: letters, digits and a few separators, never ":" (which would let one part pose as two).
const KEY_PART = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * A KV key (or cache key, or log field) that starts with the company: org:<orgId>:<part>:...
 * Two companies can never share an entry, whatever the parts are.
 */
export function tenantKey(ctx: Pick<Tenant, "orgId">, ...parts: string[]): string {
  if (!SAFE_ID.test(ctx.orgId)) throw new Error("tenantKey: unsafe company id");
  if (parts.length === 0) throw new Error("tenantKey: give at least one key part");
  for (const part of parts) {
    if (!KEY_PART.test(part)) throw new Error(`tenantKey: unsafe key part ${JSON.stringify(part)}`);
  }
  return ["org", ctx.orgId, ...parts].join(":");
}

/**
 * A Durable Object name (step 11 on), built only from the verified ids, never from tool input:
 * org:<orgId>:user:<userId> for per-user state, or org:<orgId> for company-wide state.
 */
export function tenantObjectName(ctx: Pick<Tenant, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  if (!SAFE_ID.test(ctx.orgId) || !SAFE_ID.test(ctx.userId)) throw new Error("tenantObjectName: unsafe id");
  return scope === "company" ? `org:${ctx.orgId}` : `org:${ctx.orgId}:user:${ctx.userId}`;
}

/**
 * What every queue message, Workflow run, task and event carries (step 12 on). The handler must
 * re-check the user's CURRENT membership and role before acting: the envelope says who started
 * the work, not that they are still allowed to finish it.
 */
export const TenantEnvelopeSchema = z.object({
  orgId: z.string().regex(SAFE_ID),
  userId: z.string().regex(SAFE_ID),
  requestId: z.string().min(1).max(64),
  // Step 17: the trace that started the work (OBSERVABILITY.md). Correlation only: a malformed id
  // is dropped (catch), never a reason to refuse the message, and nothing is decided from it.
  traceId: z.string().regex(/^[0-9a-f]{32}$/).catch(undefined as never).optional(),
  spanId: z.string().regex(/^[0-9a-f]{16}$/).catch(undefined as never).optional(),
});
export type TenantEnvelope = z.infer<typeof TenantEnvelopeSchema>;

export function toEnvelope(ctx: Tenant): TenantEnvelope {
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId: ctx.requestId,
    ...(ctx.traceId === undefined ? {} : { traceId: ctx.traceId }),
    ...(ctx.spanId === undefined ? {} : { spanId: ctx.spanId }),
  };
}

/** Parses an envelope read back from a queue or a run; throws on anything malformed. */
export function parseEnvelope(value: unknown): TenantEnvelope {
  return TenantEnvelopeSchema.parse(value);
}

// ---- Passing the tenant through the MCP SDK ---------------------------------------------------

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
