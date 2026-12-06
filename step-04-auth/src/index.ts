import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { auth, memberships } from "./auth";
import { servePage } from "./auth/pages";
import { createServer } from "./server";
import { resolveTenant, withTenant } from "./tenant";

// Built once, when the Worker starts. The handler holds no request data:
// for every request it calls createServer() to build a fresh McpServer for that caller,
// so any copy of the Worker can answer any request (the 2026-07-28 spec has no sessions).
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

// Since step 04 the notes tools send no notifications/resources/list_changed. The handler's
// notifier (the handler's notify property) publishes to every subscriptions/listen stream on this Worker
// copy, whichever company opened it, so one company would learn when another was active.
// Clients still get correct lists on their next call. Per-company notices need a shared,
// tenant-named coordinator (a Durable Object, step 11).

/**
 * /mcp requires a valid access token. requireMcpAuth checks its signature against our own keys,
 * its issuer, its audience (this server's /mcp URL) and its expiry. With no token, or a bad one,
 * it answers 401 with a WWW-Authenticate header that points the client to our discovery metadata.
 */
function protectedMcp(request: Request, env: Env): Promise<Response> {
  const resource = `${env.BETTER_AUTH_URL}/mcp`;
  return requireMcpAuth(
    auth,
    async (req, claims) => {
      // The company comes from the verified token; membership and role are read from D1 now.
      const tenant = await resolveTenant(claims, memberships);
      if (tenant === null) return membershipGone(env.BETTER_AUTH_URL);
      const token = req.headers.get("authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
      return mcpHandler.fetch(req, {
        authInfo: withTenant(
          {
            token,
            clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
            scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
            expiresAt: claims.exp,
            resource: new URL(resource),
          },
          tenant,
        ),
      });
    },
    { resource },
  )(request);
}

/**
 * The token is genuine but its user is no longer a member of its company. Answer 401 so the
 * client signs in again (and the user can choose a company they still belong to).
 */
function membershipGone(origin: string): Response {
  const challenge =
    `Bearer error="invalid_token", error_description="You are no longer a member of the company this connection was made for. Connect again.", ` +
    `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32001, message: "You are no longer a member of the company this connection was made for. Connect again." },
      id: null,
    }),
    { status: 401, headers: { "Content-Type": "application/json", "WWW-Authenticate": challenge } },
  );
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    // Better Auth: sign-in, the OAuth server (/api/auth/oauth2/*), its keys (/api/auth/jwks) and
    // the discovery documents clients read at the site root (/.well-known/...).
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    // The sign-in, choose-a-company and consent pages.
    const page = servePage(pathname);
    if (page !== null) return page;

    if (pathname === "/mcp") {
      return protectedMcp(request, env);
    }
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
