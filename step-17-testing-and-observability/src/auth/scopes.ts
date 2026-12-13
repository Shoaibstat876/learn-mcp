import { requireScopes, type JSONRPCRequest, type ScopeChallengeHandler } from "@modelcontextprotocol/server";
import type { CompanyRole } from "./config";

// Step 16: OAuth scopes. A scope says what a TOKEN may do; the company role (read from D1 on every
// request) says what the PERSON may do. Both must allow a call, so the role checks in the tools stay.
//
//   stockroom:read   every read tool, skill and screen, tasks/get, events/list and events/poll
//   stockroom:write  the member write tools, tasks/update and tasks/cancel
//   stockroom:admin  the admin tools (they also check the admin role themselves)
//
// Who may hold which scope (eligibility) depends only on the role in the chosen company:
// every member may hold read and write; only a current admin may hold admin.

export const SCOPE_READ = "stockroom:read";
export const SCOPE_WRITE = "stockroom:write";
export const SCOPE_ADMIN = "stockroom:admin";
export const STOCKROOM_SCOPES = [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN] as const;
export type StockroomScope = (typeof STOCKROOM_SCOPES)[number];

/** Better Auth's own sign-in scopes, kept as they were before step 16 (offline_access gives a refresh token). */
export const SIGN_IN_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

/** Every scope the authorization server knows. A request for anything else is refused (invalid_scope). */
export const ALL_SCOPES: string[] = [...SIGN_IN_SCOPES, ...STOCKROOM_SCOPES];

/**
 * The scope a client gets when its authorization request names NO scope at all. Read only: write
 * and admin are never granted unless they were asked for. Whether Claude and ChatGPT ever send a
 * request without a scope is unverified (SECURITY.md, section 4.3).
 */
export const NO_SCOPE_DEFAULT: string[] = [...SIGN_IN_SCOPES, SCOPE_READ];

/** The scopes the 401 challenge suggests a client asks for. Consent then removes any the user's role can't hold. */
export const CHALLENGE_SCOPES: string[] = [...ALL_SCOPES];

const isStockroomScope = (scope: string): scope is StockroomScope => (STOCKROOM_SCOPES as readonly string[]).includes(scope);

/** The Stockroom scopes a person with this role may hold in the company. */
export function eligibleScopes(role: CompanyRole): StockroomScope[] {
  return role === "admin" ? [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN] : [SCOPE_READ, SCOPE_WRITE];
}

/** The requested Stockroom scopes this role may NOT hold. Empty means the request is allowed. */
export function ineligibleScopes(requested: readonly string[], role: CompanyRole): StockroomScope[] {
  const eligible = new Set<string>(eligibleScopes(role));
  return requested.filter(isStockroomScope).filter((scope) => !eligible.has(scope));
}

/**
 * What consent grants: exactly what was requested, minus any Stockroom scope the role can't hold.
 * Never adds a scope. Sign-in scopes pass through unchanged.
 */
export function grantableScopes(requested: readonly string[], role: CompanyRole): string[] {
  const refused = new Set<string>(ineligibleScopes(requested, role));
  return [...new Set(requested)].filter((scope) => !refused.has(scope));
}

/**
 * What a token may do on THIS request: its granted scopes, minus any the user's CURRENT role can't
 * hold. An admin demoted after connecting loses stockroom:admin on the next call, even though the
 * token itself still names it until it expires.
 */
export function effectiveScopes(granted: readonly string[], role: CompanyRole): string[] {
  return grantableScopes(granted, role);
}

/** Splits a token's space-separated scope claim. Anything that isn't a string gives no scopes. */
export function parseScopeClaim(claim: unknown): string[] {
  return typeof claim === "string" ? claim.split(" ").filter((scope) => scope !== "") : [];
}

// ---- Which scope each request needs ------------------------------------------------------------

/** The scope each tool needs (SECURITY.md, section 4.3). Every tool the server registers must be here. */
export const TOOL_SCOPES: Readonly<Record<string, StockroomScope>> = {
  // stockroom:read
  list_my_companies: SCOPE_READ,
  get_company_settings: SCOPE_READ,
  describe_schema: SCOPE_READ,
  compare_designs: SCOPE_READ,
  find_products: SCOPE_READ,
  get_sales_summary: SCOPE_READ,
  list_orders: SCOPE_READ,
  search_sales_policy: SCOPE_READ,
  answer_business_question: SCOPE_READ,
  view_draft: SCOPE_READ,
  open_order_form: SCOPE_READ,
  get_import_status: SCOPE_READ,
  get_report_status: SCOPE_READ,
  list_recent_events: SCOPE_READ,
  // stockroom:write
  create_order: SCOPE_WRITE,
  add_to_draft: SCOPE_WRITE,
  clear_draft: SCOPE_WRITE,
  submit_draft: SCOPE_WRITE,
  start_sales_report: SCOPE_WRITE,
  generate_sales_report: SCOPE_WRITE,
  // stockroom:admin
  list_company_members: SCOPE_ADMIN,
  update_company_settings: SCOPE_ADMIN,
  invite_member: SCOPE_ADMIN,
  remove_member: SCOPE_ADMIN,
  add_policy_document: SCOPE_ADMIN,
  update_company_playbook: SCOPE_ADMIN,
  bulk_import_orders: SCOPE_ADMIN,
  approve_report: SCOPE_ADMIN,
};

/** The scope each protocol method needs. tools/call is decided per tool, above. */
export const METHOD_SCOPES: Readonly<Record<string, StockroomScope>> = {
  "resources/read": SCOPE_READ,
  "skills/list": SCOPE_READ,
  "skills/get": SCOPE_READ,
  "tasks/get": SCOPE_READ,
  "tasks/update": SCOPE_WRITE,
  "tasks/cancel": SCOPE_WRITE,
  "events/list": SCOPE_READ,
  "events/poll": SCOPE_READ,
};

/**
 * Methods that only say what the server offers, open to any valid token so a client can always
 * discover the server (and which scopes its tools need). Everything else needs a scope.
 */
export const OPEN_METHODS: ReadonlySet<string> = new Set([
  "server/discover",
  "ping",
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "prompts/list",
  "subscriptions/listen",
]);

/**
 * The scope a request needs, or null for an open method. Fails closed: a tool missing from
 * TOOL_SCOPES needs stockroom:admin, and any method not listed needs stockroom:read.
 */
export function requiredScope(request: Pick<JSONRPCRequest, "method" | "params">): StockroomScope | null {
  if (request.method === "tools/call") {
    const name = (request.params as { name?: unknown } | undefined)?.name;
    return typeof name === "string" ? (TOOL_SCOPES[name] ?? SCOPE_ADMIN) : SCOPE_ADMIN;
  }
  if (OPEN_METHODS.has(request.method)) return null;
  return METHOD_SCOPES[request.method] ?? SCOPE_READ;
}

/**
 * Step 16: the operation name an audit entry records for a request: a known tool's name, a known
 * method, or a fixed placeholder. Never a name taken as-is from the request, so a caller can't
 * write arbitrary text into their company's audit log.
 */
export function auditOperation(request: Pick<JSONRPCRequest, "method" | "params">): string {
  if (request.method === "tools/call") {
    const name = (request.params as { name?: unknown } | undefined)?.name;
    return typeof name === "string" && Object.hasOwn(TOOL_SCOPES, name) ? name : "unknown_tool";
  }
  return Object.hasOwn(METHOD_SCOPES, request.method) || OPEN_METHODS.has(request.method) ? request.method : "unknown_method";
}

/**
 * The server's scope check, run by the SDK on every request before any handler (both the
 * 2026-07-28 and the legacy transport). A missing scope gets HTTP 403 with an RFC 6750
 * `insufficient_scope` challenge naming it, so the client can ask the user for it.
 *
 * One exception, on purpose: a scope the caller's role can NEVER hold (a member calling an admin
 * tool) gets no challenge, because asking again could never succeed. The call goes on to the tool,
 * whose own role check refuses it with a clear "admins only" message.
 */
export function stockroomScopeChallenge(role: CompanyRole): ScopeChallengeHandler {
  const eligible = new Set<string>(eligibleScopes(role));
  return (context) => {
    const scope = requiredScope(context.request);
    if (scope === null || !eligible.has(scope)) return undefined;
    return requireScopes(scope)(context);
  };
}
