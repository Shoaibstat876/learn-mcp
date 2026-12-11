import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

// Step 16: the token checks on /mcp (SECURITY.md, section 4.1), through the real Worker, offline.
//
// TEST-ONLY FIXTURE, said plainly: a signing key made here, in this test, whose PUBLIC half is
// put into the LOCAL D1 sign-in database (the jwks table Better Auth reads its own keys from).
// Tokens are signed with its private half, which never leaves this file. No real token, no Step 15
// token, no deployed Worker and no remote database is involved. The Worker then checks each token
// exactly as in production (requireMcpAuth: signature, issuer, audience, expiry, azp).
// A valid token passes those checks and stops at the next step, the company lookup (the token's
// user is in no company in this empty database): that is the positive control proving the
// fixture is sound, so each refusal below is caused by the one claim that was changed.

const ISSUER = `${env.BETTER_AUTH_URL}/api/auth`;
const RESOURCE = `${env.BETTER_AUTH_URL}/mcp`;
const KID = "test-only-fixture-key";

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const encode = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));

let signingKey: CryptoKey;
let otherKey: CryptoKey; // a key the server has never seen

async function sign(claims: Record<string, unknown>, key = signingKey, kid = KID): Promise<string> {
  const head = `${encode({ alg: "EdDSA", kid, typ: "JWT" })}.${encode(claims)}`;
  const signature = await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(head));
  return `${head}.${b64url(signature)}`;
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ISSUER,
    aud: RESOURCE,
    sub: "fixtureUser1",
    azp: "fixture-client",
    org_id: "fixtureOrg1",
    scope: "openid stockroom:read",
    iat: now,
    exp: now + 300,
    ...overrides,
  };
}

async function callMcp(authorization?: string): Promise<{ status: number; challenge: string; body: string }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": "tools/list",
  };
  if (authorization !== undefined) headers.Authorization = authorization;
  const response = await SELF.fetch(RESOURCE, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  return { status: response.status, challenge: response.headers.get("WWW-Authenticate") ?? "", body: await response.text() };
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  signingKey = pair.privateKey;
  otherKey = ((await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair).privateKey;
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  // Only the public half goes into the database; the private column holds a marker, never a key.
  await env.DB.prepare('INSERT OR REPLACE INTO "jwks" ("id", "publicKey", "privateKey", "createdAt", "alg", "crv") VALUES (?, ?, ?, ?, ?, ?)')
    .bind(KID, JSON.stringify(publicJwk), "test-only-fixture-no-private-key", new Date().toISOString(), "EdDSA", "Ed25519")
    .run();
});

const REFUSED = /Bearer[^]*error="invalid_token"/;
const POSITIVE = /no longer a member of the company/;

describe("tokens /mcp accepts: only ours, for this server, unexpired (test-only fixture)", () => {
  it("positive control: a correct token passes every token check and stops at the company lookup", async () => {
    const r = await callMcp(`Bearer ${await sign(claims())}`);
    expect(r.status).toBe(401);
    expect(r.body).toMatch(POSITIVE); // past signature, issuer, audience and expiry
  });

  it("no token: 401 with resource_metadata pointing to this server's discovery document", async () => {
    const r = await callMcp();
    expect(r.status).toBe(401);
    expect(r.challenge).toMatch(/^Bearer /);
    expect(r.challenge).toContain(`resource_metadata="${env.BETTER_AUTH_URL}/.well-known/oauth-protected-resource/mcp"`);
    expect(r.body).not.toMatch(POSITIVE);
  });

  const cases: [string, () => Promise<string>][] = [
    ["a token for another audience (another server's /mcp)", () => sign(claims({ aud: "https://other-server.example/mcp" }))],
    ["a token for this server's sign-in API, not /mcp", () => sign(claims({ aud: ISSUER }))],
    ["a token with no audience", () => sign(claims({ aud: undefined }))],
    ["a token from another issuer", () => sign(claims({ iss: "https://evil.example/api/auth" }))],
    ["an expired token", () => sign(claims({ iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 }))],
    ["a token with no client (azp)", () => sign(claims({ azp: undefined }))],
    ["a token signed with a key this server never issued", () => sign(claims(), otherKey)],
    ["a token naming an unknown key", () => sign(claims(), signingKey, "no-such-key")],
    ["an unsigned token (alg none)", async () => `${encode({ alg: "none", typ: "JWT" })}.${encode(claims())}.`],
    ["a token whose claims were changed after signing", async () => {
      const [head, , signature] = (await sign(claims())).split(".");
      return `${head}.${encode(claims({ sub: "someoneElse1" }))}.${signature}`;
    }],
    ["not a JWT at all", async () => "not-a-token"],
  ];

  for (const [what, make] of cases) {
    it(`refuses ${what} with 401 invalid_token, before any company lookup`, async () => {
      const r = await callMcp(`Bearer ${await make()}`);
      expect(r.status).toBe(401);
      expect(r.challenge).toMatch(REFUSED);
      expect(r.body).not.toMatch(POSITIVE);
    });
  }
});
