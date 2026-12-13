import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { connectNewUser, decodeJwtPayload, RESOURCE, registerClient, type SignedInUser } from "../auth-helpers";

// Step 16 (SECURITY.md 4.3): the scopes a token is GRANTED at consent and KEPT on refresh, through
// the real OAuth flow, with no Neon.
//
// REAL here: Better Auth's authorize, sign-up, company choice, consent, code exchange and refresh
// through the Worker; the hooks in src/auth/config.ts (consent narrowing, the no-scope default and
// the role check at every token); the local D1 sign-in database. (/mcp is not called here: it needs
// the company's placement from Neon; see test/security/scope-demotion.test.ts.)
// STAND-INS, said plainly: synthetic users and a test client registered through Dynamic Client
// Registration on this local Worker; a membership or role is changed by writing local D1 directly
// (as an admin's change would). No real client, deployed Worker or remote database is involved.

const STOCKROOM = /^stockroom:/;

/** The Stockroom scopes in a token's scope claim, sorted. */
function stockroomScopes(accessToken: string): string[] {
  const claim = decodeJwtPayload(accessToken).scope;
  return (typeof claim === "string" ? claim.split(" ") : []).filter((s) => STOCKROOM.test(s)).sort();
}

/** POSTs a refresh to the token endpoint, optionally asking for `scope`. */
async function refresh(user: SignedInUser, clientId: string, scope?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  if (user.refreshToken === undefined) throw new Error("the connection has no refresh token");
  const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: user.refreshToken, client_id: clientId, resource: RESOURCE });
  if (scope !== undefined) form.set("scope", scope);
  const response = await user.browser.fetch("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** Adds `userId` to `orgId` with `role`, as an admin's invitation would (local D1 only). */
async function addMember(orgId: string, userId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

async function setRole(orgId: string, userId: string, role: "admin" | "member"): Promise<void> {
  const result = await env.DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "organizationId" = ?2 AND "userId" = ?3').bind(role, orgId, userId).run();
  expect(result.meta.changes).toBe(1);
}

let clientId: string;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  clientId = await registerClient();
});

describe("consent grants only requested, role-eligible scopes", () => {
  it("an admin who asks for all three Stockroom scopes gets all three", async () => {
    const admin = await connectNewUser(clientId);
    expect(stockroomScopes(admin.accessToken)).toEqual(["stockroom:admin", "stockroom:read", "stockroom:write"]);
  });

  it("a member who asks for stockroom:admin gets read and write, never admin", async () => {
    const owner = await connectNewUser(clientId);
    const member = await connectNewUser(clientId, { chooseOrgId: owner.orgId, afterSignUp: (userId) => addMember(owner.orgId, userId, "member") });
    expect(member.orgId).toBe(owner.orgId);
    expect(stockroomScopes(member.accessToken)).toEqual(["stockroom:read", "stockroom:write"]);
  });

  it("consent never adds a scope: an admin who asks for read only gets read only", async () => {
    const admin = await connectNewUser(clientId, { scope: "openid profile email offline_access stockroom:read" });
    expect(stockroomScopes(admin.accessToken)).toEqual(["stockroom:read"]);
  });

  it("an authorization request that names no scope gets read only, never write or admin", async () => {
    const admin = await connectNewUser(clientId, { scope: null });
    expect(stockroomScopes(admin.accessToken)).toEqual(["stockroom:read"]);
  });
});

describe("a refresh never widens the grant, and re-checks the role", () => {
  it("positive control: a refresh keeps exactly the granted scopes, for an admin and a member", async () => {
    const owner = await connectNewUser(clientId);
    const member = await connectNewUser(clientId, { chooseOrgId: owner.orgId, afterSignUp: (userId) => addMember(owner.orgId, userId, "member") });
    const ownerRefresh = await refresh(owner, clientId);
    expect(ownerRefresh.status).toBe(200);
    expect(stockroomScopes(String(ownerRefresh.body.access_token))).toEqual(["stockroom:admin", "stockroom:read", "stockroom:write"]);
    const memberRefresh = await refresh(member, clientId);
    expect(memberRefresh.status).toBe(200);
    expect(stockroomScopes(String(memberRefresh.body.access_token))).toEqual(["stockroom:read", "stockroom:write"]);
  });

  it("a refresh that asks for a scope outside the original grant is refused and issues no token", async () => {
    const readOnly = await connectNewUser(clientId, { scope: "openid profile email offline_access stockroom:read" });
    const widened = await refresh(readOnly, clientId, "openid offline_access stockroom:read stockroom:write stockroom:admin");
    expect(widened.status).toBeGreaterThanOrEqual(400);
    expect(widened.body.access_token).toBeUndefined();
    // The original grant still refreshes as it was.
    const same = await refresh(readOnly, clientId);
    expect(same.status).toBe(200);
    expect(stockroomScopes(String(same.body.access_token))).toEqual(["stockroom:read"]);
  });

  it("an admin demoted after consent has the refresh refused (invalid_scope), with no token", async () => {
    const owner = await connectNewUser(clientId);
    const admin = await connectNewUser(clientId, { chooseOrgId: owner.orgId, afterSignUp: (userId) => addMember(owner.orgId, userId, "admin") });
    expect(stockroomScopes(admin.accessToken)).toEqual(["stockroom:admin", "stockroom:read", "stockroom:write"]);
    await setRole(owner.orgId, admin.userId, "member");
    const refreshed = await refresh(admin, clientId);
    expect(refreshed.status).toBe(400);
    expect(refreshed.body.error).toBe("invalid_scope");
    expect(refreshed.body.access_token).toBeUndefined();
    // What the OLD token can still do is checked through /mcp in test/security/scope-demotion.test.ts:
    // /mcp needs the company's placement from Neon, which this offline suite doesn't have.
  });

  it("a removed member's refresh is refused (invalid_grant), with no token", async () => {
    const owner = await connectNewUser(clientId);
    const member = await connectNewUser(clientId, { chooseOrgId: owner.orgId, afterSignUp: (userId) => addMember(owner.orgId, userId, "member") });
    await env.DB.prepare('DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(owner.orgId, member.userId).run();
    const refreshed = await refresh(member, clientId);
    expect(refreshed.status).toBe(400);
    expect(refreshed.body.error).toBe("invalid_grant");
    expect(refreshed.body.access_token).toBeUndefined();
  });
});
