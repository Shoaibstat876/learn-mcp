import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env as workerEnv } from "cloudflare:workers";
import { auth, memberships } from "./auth";
import { memberOrgIdsOf } from "./auth/memberships";
import { APPROVALS_API, handleApprovalApi, type ApprovalDeps } from "./security/approvals";
import { userStateFor } from "./state/user-state";
import { CHALLENGE_SCOPES, effectiveScopes, parseScopeClaim } from "./auth/scopes";
import { servePage } from "./auth/pages";
import { neonPlacements } from "./db/tenant-db";
import { handleEventDeadLetter, handleEventMessage } from "./events/consumer";
import { EVENTS_DLQ, EVENTS_QUEUE } from "./events/messages";
import { eventConsumerDeps } from "./events/runtime";
import { consumeBatch, handleDeadLetter, handleImportMessage, type ConsumerDeps } from "./imports/consumer";
import { IMPORT_DLQ, IMPORT_QUEUE } from "./imports/messages";
import { createServer } from "./server";
import { resolveTenant, withTenant } from "./tenant";
import { safeCode } from "./security/safe-log";
import { consoleSink, emit, requestRefusedRecord } from "./observability/log";
import { observeQueueMessages } from "./observability/queue";
import { activeSpanIds } from "./observability/trace";

// Step 11: the Durable Object class must be exported from the Worker's main module.
export { UserState } from "./state/user-state";
// Step 13: the Workflow class must be exported from the main module too (cloudflare.config.ts "exports").
export { SalesReportWorkflow } from "./reports/workflow";

// Step 12: what the queue consumers read the company's placement and the user's current role
// from: the same lookups /mcp uses for every request (Neon's tenants table, D1's member table).
const consumerDeps: ConsumerDeps = { memberships, placements: neonPlacements };

// Step 16 (issue #35): the browser approval API, with the real Better Auth session and D1 lookups.
const approvalDeps: ApprovalDeps = {
  origin: workerEnv.BETTER_AUTH_URL,
  async sessionUserId(headers) {
    const session = await auth.api.getSession({ headers });
    return session?.user?.id ?? null;
  },
  memberOrgIds: (userId) => memberOrgIdsOf(workerEnv.DB, userId),
  stateFor: (owner) => userStateFor(owner),
};

// Built once, when the Worker starts. The handler holds no request data:
// for every request it calls createServer() to build a fresh McpServer for that caller,
// so any copy of the Worker can answer any request (the 2026-07-28 spec has no sessions).
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

// Since step 04 the server sends no notifications/resources/list_changed. The handler's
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
      // The company comes from the verified token; membership and role are read from D1 now,
      // and the company's tier (which database it uses) from the shared database's tenants table.
      // Step 17: this request's trace ids (when traced), for logs and for every envelope it sends.
      const span = activeSpanIds();
      let tenant;
      try {
        tenant = await resolveTenant(claims, memberships, neonPlacements);
      } catch (error) {
        console.error("tenant resolution failed", { code: safeCode(error) });
        emit(consoleSink, requestRefusedRecord({ reason: "tenant_unavailable", traceId: span?.traceId }));
        return tenantUnavailable();
      }
      if (tenant === null) {
        emit(consoleSink, requestRefusedRecord({ reason: "membership_gone", traceId: span?.traceId }));
        return membershipGone(env.BETTER_AUTH_URL);
      }
      if (span !== undefined) tenant = { ...tenant, traceId: span.traceId, spanId: span.spanId };
      const token = req.headers.get("authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
      return mcpHandler.fetch(req, {
        authInfo: withTenant(
          {
            token,
            clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
            // Step 16: only the granted scopes the user's CURRENT role may hold. src/server.ts
            // checks the scope each tool and method needs; the tools still check the role.
            scopes: effectiveScopes(parseScopeClaim(claims.scope), tenant.role),
            expiresAt: claims.exp,
            resource: new URL(resource),
          },
          tenant,
        ),
      });
    },
    // Step 16: the 401 challenge suggests the Stockroom scopes; consent grants only those the role allows.
    { resource, challengeScopes: CHALLENGE_SCOPES },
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

/** The company's placement could not be read: refuse (never guess a database) and ask to retry. */
function tenantUnavailable(): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "The server could not load your company just now. Try again in a moment." }, id: null }),
    { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "5" } },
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

    // Step 16 (issue #35): the browser approval API (the page itself is served below).
    if (pathname.startsWith(APPROVALS_API)) return handleApprovalApi(request, approvalDeps);

    // The sign-in, choose-a-company, consent and approval pages.
    const page = servePage(pathname);
    if (page !== null) return page;

    if (pathname === "/mcp") {
      return protectedMcp(request, env);
    }
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },

  // Step 12: the queue consumer, in the same Worker as /mcp. Cloudflare calls it with a batch of
  // messages from one queue; batch.queue says which. Each message is acknowledged or retried on
  // its own (src/imports/consumer.ts).
  async queue(batch, _env, _ctx) {
    // Step 17: each message is observed (one span, one log line; src/observability/queue.ts).
    if (batch.queue === IMPORT_QUEUE) return consumeBatch(batch, observeQueueMessages(batch.queue, (body) => handleImportMessage(body, consumerDeps)));
    if (batch.queue === IMPORT_DLQ) return consumeBatch(batch, observeQueueMessages(batch.queue, (body) => handleDeadLetter(body, consumerDeps)));
    // Step 15: business events, delivered to each subscribed member's UserState; and their dead letters.
    if (batch.queue === EVENTS_QUEUE) return consumeBatch(batch, observeQueueMessages(batch.queue, (body) => handleEventMessage(body, eventConsumerDeps)));
    if (batch.queue === EVENTS_DLQ) return consumeBatch(batch, observeQueueMessages(batch.queue, (body) => handleEventDeadLetter(body, eventConsumerDeps)));
    // Only a configuration mistake can bring another queue here. Process nothing, so the messages
    // are retried and, on a queue with a dead-letter queue, set aside rather than lost.
    console.error("batch from an unexpected queue", { queue: batch.queue, messages: batch.messages.length });
    batch.retryAll();
  },
} satisfies ExportedHandler<Env>;
