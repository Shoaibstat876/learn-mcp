// Better Auth, configured as the OAuth server for this MCP server.
//
// This file must not import "cloudflare:workers": Better Auth's CLI (npx auth generate) loads it
// in Node.js to work out the database schema. The Worker builds the real instance in ./index.ts.

import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { ALL_SCOPES, grantableScopes, ineligibleScopes, NO_SCOPE_DEFAULT, parseScopeClaim } from "./scopes";

/** The company roles this step uses. The creator of a personal company is its admin. */
export const COMPANY_ROLES = ["member", "admin"] as const;
export type CompanyRole = (typeof COMPANY_ROLES)[number];

/** The pages the Worker serves for the sign-in flow (see ./pages.ts). */
export const PAGES = {
  signIn: "/sign-in",
  selectCompany: "/select-company",
  consent: "/consent",
  acceptInvitation: "/accept-invitation",
} as const;

/** Reads company memberships. The Worker passes a D1 implementation (./memberships.ts). */
export interface MembershipLookup {
  /** The user's role in the company, or null when they are not (or no longer) a member. */
  roleIn(userId: string, orgId: string): Promise<CompanyRole | null>;
}

export interface AuthSettings {
  /** Better Auth's database: the D1 binding in the Worker. */
  database: BetterAuthOptions["database"];
  /** The Worker's public origin, for example https://learn-mcp-step-16.<account>.workers.dev. */
  baseURL: string;
  /** Signs cookies, the OAuth query and encrypts stored keys. A secret, never in git. */
  secret: string;
  memberships: MembershipLookup;
  /** The CIMD network transport (./cimd-fetch.ts). */
  fetchClientMetadataResource: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Rate limiting is on unless this is false (only the test suite turns it off). */
  rateLimit?: boolean;
}

/**
 * OAuth client management routes the server does not need. By default any signed-in user may
 * call them (Better Auth's forgiving clientPrivileges default), and they skip the Dynamic Client
 * Registration checks below, so they are switched off. AI apps register through /oauth2/register
 * or CIMD instead. (skip_consent can only be set on server-only admin routes, never over HTTP.)
 */
const CLIENT_MANAGEMENT_PATHS = [
  "/oauth2/create-client",
  "/oauth2/get-client",
  "/oauth2/get-clients",
  "/oauth2/update-client",
  "/oauth2/client/rotate-secret",
  "/oauth2/delete-client",
];

const NAME_MAX = 60;

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** DCR fallback policy: only public clients, and redirects only to https or a loopback address. */
function checkDynamicRegistration(body: unknown): void {
  const metadata = (body ?? {}) as { token_endpoint_auth_method?: unknown; redirect_uris?: unknown };
  if (metadata.token_endpoint_auth_method !== "none") {
    throw new APIError("BAD_REQUEST", {
      error: "invalid_client_metadata",
      error_description: 'Only public clients may register: set token_endpoint_auth_method to "none".',
    });
  }
  const uris = Array.isArray(metadata.redirect_uris) ? metadata.redirect_uris : [];
  for (const uri of uris) {
    let url: URL | undefined;
    try {
      url = new URL(String(uri));
    } catch {
      url = undefined;
    }
    const allowed =
      url !== undefined &&
      url.username === "" &&
      url.password === "" &&
      (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname)));
    if (!allowed) {
      throw new APIError("BAD_REQUEST", {
        error: "invalid_redirect_uri",
        error_description: "Redirect URIs must use https, or http on a loopback address.",
      });
    }
  }
}

export function createAuth(settings: AuthSettings) {
  const { memberships } = settings;
  const resource = `${settings.baseURL}/mcp`;

  /** The company chosen on the select-company page, checked against the membership table. */
  async function chosenCompany(userId: string, activeOrganizationId: unknown): Promise<string | null> {
    if (typeof activeOrganizationId !== "string" || activeOrganizationId === "") return null;
    return (await memberships.roleIn(userId, activeOrganizationId)) === null ? null : activeOrganizationId;
  }

  /**
   * Step 16: the scope list consent should grant, or null to leave the request unchanged. The
   * requested scopes come from the form (scope) or the signed authorization query (oauth_query).
   * Reading oauth_query before Better Auth checks its signature is safe: the consent endpoint then
   * refuses any scope that was not in the signed request ("Scope not originally requested").
   */
  async function narrowConsent(ctx: { body?: Record<string, unknown> } & Parameters<typeof getSessionFromCtx>[0]): Promise<string | null> {
    const fromForm = typeof ctx.body?.scope === "string" ? ctx.body.scope : undefined;
    const fromQuery = typeof ctx.body?.oauth_query === "string" ? new URLSearchParams(ctx.body.oauth_query).get("scope") : null;
    const requested = parseScopeClaim(fromForm ?? fromQuery ?? "");
    if (requested.length === 0) return null;
    const session = await getSessionFromCtx(ctx);
    if (!session) return null; // Better Auth refuses consent without a session itself.
    const orgId = await chosenCompany(session.user.id, (session.session as { activeOrganizationId?: unknown }).activeOrganizationId);
    if (orgId === null) return null; // consentReferenceId below refuses with "choose a company".
    const role = await memberships.roleIn(session.user.id, orgId);
    if (role === null || ineligibleScopes(requested, role).length === 0) return null;
    const granted = grantableScopes(requested, role);
    if (granted.length === 0) {
      throw new APIError("FORBIDDEN", { error: "invalid_scope", error_description: "Your role in this company can't grant the permissions this app asked for." });
    }
    return granted.join(" ");
  }

  return betterAuth({
    appName: "Stockroom sales (learn-mcp step 12)",
    baseURL: settings.baseURL,
    secret: settings.secret,
    database: settings.database,

    // Sign-in by email and password, with no email verification. A bootcamp limitation:
    // anyone can create an account, and each new account only ever reaches its own company.
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      minPasswordLength: 12,
      maxPasswordLength: 128,
    },

    // Workers sit behind Cloudflare, which puts the caller's address in this header.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },

    // Better Auth's JWT plugin signs access tokens and publishes the keys at /api/auth/jwks.
    // Its own /token route is turned off: tokens come only from the OAuth flow.
    disabledPaths: ["/token", ...CLIENT_MANAGEMENT_PATHS],

    // Better Auth only rate-limits when NODE_ENV is "production", which a Worker does not set,
    // so it is switched on explicitly. Counts live in D1 so every Worker copy shares them
    // (memory would reset per isolate). Sign-in and sign-up: 3 tries per 10 seconds per address.
    rateLimit: { enabled: settings.rateLimit ?? true, storage: "database" },

    // No usage data leaves the server.
    telemetry: { enabled: false },

    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/oauth2/register") checkDynamicRegistration(ctx.body);
        // Step 16: a client that names no scope gets read only, never write or admin. Without this,
        // Better Auth would fall back to every scope the client registered for.
        if (ctx.path === "/oauth2/authorize") {
          const scope = ctx.query?.scope;
          if (typeof scope !== "string" || scope.trim() === "") {
            return { context: { query: { ...ctx.query, scope: NO_SCOPE_DEFAULT.join(" ") } } };
          }
        }
        // Step 16: consent grants only the requested scopes the user's role in the chosen company
        // may hold. A member who is asked for stockroom:admin is granted the rest without it.
        if (ctx.path === "/oauth2/consent" && ctx.body?.accept === true) {
          const narrowed = await narrowConsent(ctx);
          if (narrowed !== null) return { context: { body: { ...ctx.body, scope: narrowed } } };
        }
        if (ctx.path === "/sign-up/email") {
          const name = typeof ctx.body?.name === "string" ? ctx.body.name.trim() : "";
          if (name.length === 0 || name.length > NAME_MAX) {
            throw new APIError("BAD_REQUEST", { message: `Name must be 1 to ${NAME_MAX} characters.` });
          }
        }
      }),
    },

    databaseHooks: {
      user: {
        create: {
          // Every new user gets a personal company, with themselves as its admin.
          after: async (user, context) => {
            if (context === null) throw new Error("Cannot create the personal company without a request context.");
            const adapter = context.context.adapter;
            const now = new Date();
            const company = await adapter.create<Record<string, unknown>, { id: string }>({
              model: "organization",
              data: { name: `${user.name}'s company`, slug: `personal-${user.id}`, createdAt: now },
            });
            await adapter.create({
              model: "member",
              data: { organizationId: company.id, userId: user.id, role: "admin", createdAt: now },
            });
          },
        },
      },
    },

    plugins: [
      jwt({ disableSettingJwtHeader: true }),

      organization({
        // Companies are created only by the sign-up hook above, never by a client call.
        allowUserToCreateOrganization: false,
        creatorRole: "admin",
        // The server sends no email and does not verify addresses at sign-up, so anyone could
        // sign up with an invitee's address. An invitation is therefore accepted only by a signed-in
        // user whose email is VERIFIED and matches it (TENANCY.md records how a test user is
        // verified by hand). The plugin also checks the email match and the expiry itself.
        requireEmailVerificationOnInvitation: true,
      }),

      // mcp() is the OAuth 2.1 server. It binds every access token to this server's /mcp URL
      // (the token's audience) and serves the protected-resource metadata clients read after a 401.
      mcp({
        resource,
        loginPage: PAGES.signIn,
        consentPage: PAGES.consent,
        // Sign-in for people only: no machine-to-machine client_credentials grant.
        grantTypes: ["authorization_code", "refresh_token"],
        accessTokenExpiresIn: 3600,
        // Step 16: Better Auth's sign-in scopes plus stockroom:read, stockroom:write and
        // stockroom:admin (see ./scopes.ts). Also published as scopes_supported in the metadata.
        scopes: ALL_SCOPES,

        // Dynamic Client Registration stays on only as the fallback the spec still allows,
        // for apps that don't use CIMD. checkDynamicRegistration() narrows what may register.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",

        // After sign-in and before consent, the user picks which company to connect.
        postLogin: {
          page: PAGES.selectCompany,
          shouldRedirect: async ({ user, session, isContinuation }) => {
            // Ask on every new authorization. On the way back, accept only a real membership.
            if (!isContinuation) return true;
            return (await chosenCompany(user.id, session.activeOrganizationId)) === null;
          },
          consentReferenceId: async ({ user, session }) => {
            const orgId = await chosenCompany(user.id, session.activeOrganizationId);
            if (orgId === null) {
              throw new APIError("BAD_REQUEST", {
                error: "set_organization",
                error_description: "Choose one of your companies before you continue.",
              });
            }
            return orgId;
          },
        },

        // The chosen company goes into the access token. It is re-checked here on every token and
        // refresh, and the MCP endpoint re-checks the membership and reads the role on every request.
        // Step 16: and the token's scopes are re-checked against the CURRENT role, at the code
        // exchange and on every refresh. Consent already removed scopes the role can't hold; this
        // refuses any that got past it, and refuses a refresh for an admin who has since been
        // demoted (the app reconnects and is granted read and write). Better Auth itself never
        // lets a refresh add a scope the original grant did not have.
        customAccessTokenClaims: async ({ user, referenceId, scopes }) => {
          const role = user && referenceId ? await memberships.roleIn(user.id, referenceId) : null;
          if (!user || !referenceId || role === null) {
            throw new APIError("BAD_REQUEST", {
              error: "invalid_grant",
              error_description: "You are no longer a member of the company this connection was made for.",
            });
          }
          if (ineligibleScopes(scopes, role).length > 0) {
            throw new APIError("BAD_REQUEST", {
              error: "invalid_scope",
              error_description: "Your role in this company no longer allows the permissions this connection holds. Connect again.",
            });
          }
          return { org_id: referenceId };
        },
      }),

      // Client ID Metadata Documents: the app's client_id is the URL of its own description.
      cimd({
        fetchClientMetadataResource: settings.fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
