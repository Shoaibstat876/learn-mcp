import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Browser, ORIGIN, RESOURCE, connectNewUser, registerClient, type SignedInUser } from "./auth-helpers";
import { callTool, mcpRaw, mcpRequest, useToken } from "./mcp";
import { createNote, type NotesPageOut, testAccount } from "./notes-helpers";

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

describe("notes are per user and per company", () => {
  it("a user in another company cannot list, read, delete or attach someone else's note", async () => {
    const alice = await connectNewUser(clientId);
    const bob = await connectNewUser(clientId);
    expect(bob.orgId).not.toBe(alice.orgId);

    const account = testAccount("Isolation Co");
    const note = await as(alice, () => createNote({ account, text: "Alice's private note." }));

    const bobList = await as(bob, () => callTool("list_notes", { account }));
    expect((bobList.body.result?.structuredContent as unknown as NotesPageOut).notes).toEqual([]);

    const bobGet = await as(bob, () => callTool("get_note", { id: note.id }));
    expect(bobGet.body.result?.isError).toBe(true);
    expect(JSON.stringify(bobGet.body.result)).not.toContain("Alice's private note.");

    const bobRead = await as(bob, () => mcpRequest("resources/read", { uri: `note://${note.id}` }));
    expect(bobRead.body.error).toBeDefined();

    const bobDelete = await as(bob, () => callTool("delete_note", { id: note.id }));
    expect(bobDelete.body.result?.structuredContent).toEqual({ deleted_id: note.id, existed: false });

    // Alice's note is untouched.
    const aliceGet = await as(alice, () => callTool("get_note", { id: note.id }));
    expect(aliceGet.body.result?.isError).not.toBe(true);
  });

  it("a colleague in the same company still sees only their own notes", async () => {
    const alice = await connectNewUser(clientId);
    const colleague = await connectColleague(alice.orgId, "member");
    expect(colleague.orgId).toBe(alice.orgId);

    const account = testAccount("Shared Company Co");
    const note = await as(alice, () => createNote({ account, text: "Only Alice's." }));
    const list = await as(colleague, () => callTool("list_notes", { account }));
    expect((list.body.result?.structuredContent as unknown as NotesPageOut).notes).toEqual([]);
    const get = await as(colleague, () => callTool("get_note", { id: note.id }));
    expect(get.body.result?.isError).toBe(true);
  });

  it("stores every note under org:<orgId>:user:<userId>:note:<noteId>", async () => {
    const alice = await connectNewUser(clientId);
    const note = await as(alice, () => createNote({ account: testAccount("Key Co"), text: "Where am I stored?" }));
    const stored = await env.NOTES.get(`org:${alice.orgId}:user:${alice.userId}:note:${note.id}`);
    expect(stored).not.toBeNull();
    expect(await env.NOTES.get(`note:${note.id}`)).toBeNull();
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
