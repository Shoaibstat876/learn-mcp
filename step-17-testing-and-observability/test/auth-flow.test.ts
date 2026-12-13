import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORIGIN, RESOURCE, connectNewUser, decodeJwtPayload, registerClient } from "./auth-helpers";

describe("discovery metadata", () => {
  it("serves protected-resource metadata for /mcp, naming this server as its authorization server", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { resource: string; authorization_servers: string[] };
    expect(metadata.resource).toBe(RESOURCE);
    expect(metadata.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
  });

  it("serves authorization-server metadata that advertises CIMD, public clients and S256 PKCE", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/.well-known/oauth-authorization-server/api/auth`);
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.grant_types_supported).not.toContain("client_credentials");
  });
});

describe("sign-up and the OAuth flow", () => {
  it("creates a personal company with the new user as its admin", async () => {
    const clientId = await registerClient();
    const user = await connectNewUser(clientId);
    const member = await env.DB.prepare('SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2')
      .bind(user.userId, user.orgId)
      .first<{ role: string }>();
    expect(member?.role).toBe("admin");
  });

  it("issues an access token bound to /mcp that carries the chosen company", async () => {
    const clientId = await registerClient();
    const user = await connectNewUser(clientId);
    const claims = decodeJwtPayload(user.accessToken);
    expect(claims.iss).toBe(`${ORIGIN}/api/auth`);
    expect([claims.aud].flat()).toContain(RESOURCE);
    expect(claims.sub).toBe(user.userId);
    expect(claims.org_id).toBe(user.orgId);
    expect(claims.azp).toBe(clientId);
  });

  it("refuses to sign up a name that is empty or too long", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ name: "x".repeat(61), email: "too-long@example.test", password: "correct-horse-battery-staple" }),
    });
    expect(response.status).toBe(400);
  });

  it("does not let a signed-in user create extra companies through the API", async () => {
    const clientId = await registerClient();
    const user = await connectNewUser(clientId);
    const response = await user.browser.fetch("/api/auth/organization/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Sneaky Co", slug: "sneaky-co" }),
    });
    expect(response.status).toBe(403);
  });
});

describe("dynamic client registration fallback", () => {
  const register = (body: Record<string, unknown>) =>
    exports.default.fetch(`${ORIGIN}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "x", response_types: ["code"], grant_types: ["authorization_code"], ...body }),
    });

  it("refuses confidential clients", async () => {
    const response = await register({ redirect_uris: ["https://app.example.test/cb"], token_endpoint_auth_method: "client_secret_basic" });
    expect(response.status).toBe(400);
  });

  it("refuses a missing token_endpoint_auth_method (which would default to a confidential client)", async () => {
    const response = await register({ redirect_uris: ["https://app.example.test/cb"] });
    expect(response.status).toBe(400);
  });

  it.each([
    "http://evil.example.test/cb",
    "myapp://callback",
    "https://user:pass@app.example.test/cb",
    "javascript:alert(1)",
  ])("refuses the redirect URI %s", async (uri) => {
    const response = await register({ redirect_uris: [uri], token_endpoint_auth_method: "none" });
    expect(response.status).toBe(400);
  });

  it("accepts a public client with a loopback redirect (a local app such as the MCP Inspector)", async () => {
    const response = await register({ redirect_uris: ["http://localhost:6274/oauth/callback"], token_endpoint_auth_method: "none" });
    expect(response.status).toBeLessThan(300);
  });
});
