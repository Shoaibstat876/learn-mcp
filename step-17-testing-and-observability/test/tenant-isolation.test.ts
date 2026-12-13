import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Browser, ORIGIN, RESOURCE, connectNewUser, registerClient, type SignedInUser } from "./auth-helpers";
import { callTool, mcpRaw, mcpRequest, useToken } from "./mcp";
import { ask, deleteOrder, seedCompany } from "./sales-helpers";

// Synthetic users only, on the local test database. Each test acts as one user via useToken().

let clientId: string;
beforeAll(async () => {
  clientId = await registerClient();
});
afterEach(() => useToken(undefined));

async function as<T>(user: SignedInUser, work: () => Promise<T>): Promise<T> {
  useToken(user.accessToken);
  try {
    return await work();
  } finally {
    useToken(undefined);
  }
}

async function addMember(orgId: string, userId: string, role: "member" | "admin"): Promise<void> {
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

async function setRole(orgId: string, userId: string, role: string): Promise<void> {
  await env.DB.prepare('UPDATE "member" SET "role" = ?3 WHERE "organizationId" = ?1 AND "userId" = ?2').bind(orgId, userId, role).run();
}

async function removeMember(orgId: string, userId: string): Promise<void> {
  await env.DB.prepare('DELETE FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(orgId, userId).run();
}

/** Connects a second user who has also been added to `orgId` with `role`, and chose that company. */
function connectColleague(orgId: string, role: "member" | "admin"): Promise<SignedInUser> {
  return connectNewUser(clientId, { chooseOrgId: orgId, afterSignUp: (userId) => addMember(orgId, userId, role) });
}

describe("the /mcp endpoint requires a valid token", () => {
  it("answers 401 with discovery info when there is no token", async () => {
    useToken(null);
    const response = await mcpRaw("tools/list");
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("answers 401 to a token that is not a JWT", async () => {
    useToken("not-a-real-token");
    expect((await mcpRaw("tools/list")).status).toBe(401);
  });

  it("answers 401 when the company inside a real token is swapped for another (the signature breaks)", async () => {
    const alice = await connectNewUser(clientId);
    const mallory = await connectNewUser(clientId);
    const [header, payload, signature] = alice.accessToken.split(".");
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    claims.org_id = mallory.orgId;
    const forged = btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    useToken(`${header}.${forged}.${signature}`);
    expect((await mcpRaw("tools/list")).status).toBe(401);
  });

  it("serves a valid token", async () => {
    const alice = await connectNewUser(clientId);
    const response = await as(alice, () => mcpRequest<{ tools: { name: string }[] }>("tools/list"));
    expect(response.status).toBe(200);
    expect(response.body.result?.tools.map((tool) => tool.name)).toContain("list_company_members");
  });
});

describe("sales data is per company (real Postgres, step-17-test branch)", () => {
  // Two sign-ups, one seed and eight tool calls, each a fresh connection to Neon plus (from step 16)
  // an audit write: 74 s measured on 12 December 2026 from a machine far from US East 2, so the
  // 60 s default is too short. 150 s is about twice that; every assertion is unchanged.
  it("a company with no sales sees none of another company's sales, in any tool", { timeout: 150_000 }, async () => {
    const alice = await connectNewUser(clientId);
    const bob = await connectNewUser(clientId);
    expect(bob.orgId).not.toBe(alice.orgId);
    await seedCompany(alice.orgId);

    expect((await as(alice, () => ask("average_order_value"))).rows[0]).toMatchObject({ orders: 73, revenue: "11059.40" });
    // Bob's company has no rows: every question comes back empty, never Alice's numbers.
    expect((await as(bob, () => ask("average_order_value"))).rows[0]).toEqual({ orders: 0, revenue: "0.00", average_order_value: "0.00" });
    for (const question of ["top_products", "best_customers", "largest_orders", "monthly_revenue", "unsold_products"]) {
      expect((await as(bob, () => ask(question))).rows).toEqual([]);
    }
    const compare = await as(bob, () => callTool("compare_designs", { question: "best_customers" }));
    const result = compare.body.result?.structuredContent as { flat: { rows: unknown[] }; normalized: { rows: unknown[] }; anomalies: { multi_value_rows: number } };
    expect(result.flat.rows).toEqual([]);
    expect(result.normalized.rows).toEqual([]);
    expect(result.anomalies.multi_value_rows).toBe(0);
    expect(JSON.stringify(compare.body.result)).not.toContain("Harbor Mart");
  });

  it("two companies with similar data each see only their own rows", async () => {
    const alice = await connectNewUser(clientId);
    const bob = await connectNewUser(clientId);
    await seedCompany(alice.orgId);
    await seedCompany(bob.orgId);
    // Make Bob's data different: remove his biggest order. Alice's must not change.
    await deleteOrder(bob.orgId, "SO-1029");
    expect((await as(bob, () => ask("average_order_value"))).rows[0]).toMatchObject({ orders: 72, revenue: "10603.90" });
    expect((await as(bob, () => ask("largest_orders"))).rows[0]).toMatchObject({ order_ref: "SO-1015" });
    expect((await as(alice, () => ask("average_order_value"))).rows[0]).toMatchObject({ orders: 73, revenue: "11059.40" });
    expect((await as(alice, () => ask("largest_orders"))).rows[0]).toMatchObject({ order_ref: "SO-1029" });
  });

  it("takes no company id: an org_id argument cannot pick another company", async () => {
    const alice = await connectNewUser(clientId);
    const bob = await connectNewUser(clientId);
    await seedCompany(alice.orgId);
    const response = await as(bob, () =>
      callTool("answer_business_question", { question: "average_order_value", org_id: alice.orgId, orgId: alice.orgId }),
    );
    // Either refused for the unknown argument, or answered for Bob's own (empty) company.
    const rows = (response.body.result?.structuredContent as { rows?: { orders: number }[] } | undefined)?.rows;
    if (rows !== undefined) expect(rows[0]?.orders).toBe(0);
    expect(JSON.stringify(response.body)).not.toContain("11059.40");
  });

  it("sales data is company-wide: a colleague in the same company sees the same answers", async () => {
    const alice = await connectNewUser(clientId);
    await seedCompany(alice.orgId);
    const colleague = await connectColleague(alice.orgId, "member");
    expect((await as(colleague, () => ask("average_order_value"))).rows[0]).toMatchObject({ orders: 73, revenue: "11059.40" });
  });

  it("a removed colleague can no longer read the company's sales (401 on the next call)", async () => {
    const alice = await connectNewUser(clientId);
    await seedCompany(alice.orgId);
    const colleague = await connectColleague(alice.orgId, "member");
    await removeMember(alice.orgId, colleague.userId);
    const response = await as(colleague, () => mcpRaw("tools/call", { name: "answer_business_question", arguments: { question: "average_order_value" } }));
    expect(response.status).toBe(401);
  });
});

describe("list_company_members is for admins only", () => {
  it("an admin sees the company's members", async () => {
    const alice = await connectNewUser(clientId);
    const colleague = await connectColleague(alice.orgId, "member");
    const response = await as(alice, () => callTool("list_company_members", {}));
    expect(response.body.result?.isError).not.toBe(true);
    const result = response.body.result?.structuredContent as { members: { role: string }[]; count: number };
    expect(result.count).toBe(2);
    expect(result.members.map((member) => member.role).sort()).toEqual(["admin", "member"]);
    expect(colleague.userId).not.toBe(alice.userId);
  });

  it("a member gets a clear 403-style error", async () => {
    const alice = await connectNewUser(clientId);
    const colleague = await connectColleague(alice.orgId, "member");
    const response = await as(colleague, () => callTool("list_company_members", {}));
    expect(response.body.result?.isError).toBe(true);
    expect(response.body.result?.content[0]?.text).toContain("403 Forbidden");
  });

  it("takes no company id: extra arguments are ignored and cannot pick another company", async () => {
    const alice = await connectNewUser(clientId);
    const other = await connectNewUser(clientId);
    const response = await as(alice, () => callTool("list_company_members", { orgId: other.orgId, organizationId: other.orgId }));
    const result = response.body.result?.structuredContent as { members: { email: string }[] } | undefined;
    // Either the call is refused for the unknown arguments, or it lists Alice's own company only.
    if (result !== undefined) expect(result.members).toHaveLength(1);
  });
});

describe("membership and role are checked on every request", () => {
  it("a demotion takes effect on the next call with the same token", async () => {
    const alice = await connectNewUser(clientId);
    expect((await as(alice, () => callTool("list_company_members", {}))).body.result?.isError).not.toBe(true);
    await setRole(alice.orgId, alice.userId, "member");
    const after = await as(alice, () => callTool("list_company_members", {}));
    expect(after.body.result?.isError).toBe(true);
  });

  it("removal from the company is refused on the next call with the same token (401)", async () => {
    const alice = await connectNewUser(clientId);
    const colleague = await connectColleague(alice.orgId, "member");
    expect((await as(colleague, () => mcpRaw("tools/list"))).status).toBe(200);
    await removeMember(alice.orgId, colleague.userId);
    const response = await as(colleague, () => mcpRaw("tools/list"));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("an unknown role grants nothing", async () => {
    const alice = await connectNewUser(clientId);
    await setRole(alice.orgId, alice.userId, "guest");
    expect((await as(alice, () => mcpRaw("tools/list"))).status).toBe(401);
  });

  it("a removed user cannot refresh their token for that company", async () => {
    const alice = await connectNewUser(clientId);
    const colleague = await connectColleague(alice.orgId, "member");
    expect(colleague.refreshToken).toBeDefined();
    await removeMember(alice.orgId, colleague.userId);
    const response = await new Browser().fetch("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: colleague.refreshToken ?? "",
        client_id: clientId,
        resource: RESOURCE,
      }).toString(),
    });
    expect(response.ok).toBe(false);
    expect(((await response.json()) as { error?: string }).error).toBe("invalid_grant");
  });
});
