import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { connectNewUser, decodeJwtPayload, registerClient } from "../auth-helpers";
import { callTool, useToken } from "../mcp";
import { seedCompany } from "../sales-helpers";

// Step 16 (SECURITY.md 4.3), against real Postgres on the step-16-test branch: an admin demoted
// AFTER consent keeps an unexpired token that still names stockroom:admin, yet the next /mcp call
// can no longer use an admin tool, because the role is read from D1 on every request.
// The refresh side (refused with invalid_scope) is in test/offline/scope-consent-refresh.test.ts.
// REAL: the OAuth flow, the issued token, /mcp, the tenant module and the role check.
// STAND-IN: the demotion is a direct write to the local D1 sign-in database, as an admin's change would be.

let clientId: string;
afterEach(() => useToken(undefined));
beforeAll(async () => {
  clientId = await registerClient();
});

describe("an admin demoted after consent", () => {
  it("can call an admin tool before the demotion, and is refused with the same token right after it", async () => {
    const owner = await connectNewUser(clientId);
    await seedCompany(owner.orgId);
    const admin = await connectNewUser(clientId, {
      chooseOrgId: owner.orgId,
      afterSignUp: (userId) =>
        env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
          .bind(crypto.randomUUID(), owner.orgId, userId, "admin", new Date().toISOString())
          .run()
          .then(() => undefined),
    });
    expect(String(decodeJwtPayload(admin.accessToken).scope)).toContain("stockroom:admin");

    // Positive control: the same call succeeds while the user is still an admin.
    useToken(admin.accessToken);
    const before = await callTool("list_company_members", {});
    expect(before.status).toBe(200);
    expect(before.body.result?.isError ?? false).toBe(false);

    const demoted = await env.DB.prepare('UPDATE "member" SET "role" = ?1 WHERE "organizationId" = ?2 AND "userId" = ?3')
      .bind("member", owner.orgId, admin.userId)
      .run();
    expect(demoted.meta.changes).toBe(1);

    // Same token, still naming stockroom:admin: the role check refuses the now-member, and a
    // read tool still works (the demotion took admin away, not the connection).
    const after = await callTool("list_company_members", {});
    expect(after.body.result?.isError).toBe(true);
    expect(after.body.result?.content[0]?.text).toContain("403 Forbidden");
    const read = await callTool("get_company_settings", {});
    expect(read.body.result?.isError ?? false).toBe(false);
  });
});
