import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, mcpRequest } from "./mcp";
import { createNote, listAllPages, testAccount, type NoteOut } from "./notes-helpers";

interface ListedTool {
  name: string;
  title?: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
}

describe("tools/list", () => {
  it("lists exactly the four notes tools and the admin members tool, with titles and the right annotations", async () => {
    const response = await mcpRequest<{ tools: ListedTool[] }>("tools/list");
    const tools = response.body.result?.tools ?? [];
    // The deliberately bad "notes" tool must not be registered.
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);

    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    for (const tool of tools) {
      expect(tool.title).toBeTruthy();
    }
    expect(byName.list_notes?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get_note?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.create_note?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
    expect(byName.delete_note?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
    expect(byName.list_company_members?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });
});

describe("notes lifecycle", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const account = testAccount("Karachi Foods");
    const note = await createNote({
      account: `  ${account}  `,
      text: "Called Ali, wants a price list on Friday.",
      follow_up_on: "2026-12-11",
    });
    expect(note).toMatchObject({ account, kind: "call", follow_up_on: "2026-12-11" });

    const read = await callTool("get_note", { id: note.id });
    expect(read.body.result?.structuredContent).toEqual(note);

    const listed = await listAllPages({ account, limit: 20 });
    expect(listed.notes.map((n) => n.id)).toEqual([note.id]);

    const deleted = await callTool("delete_note", { id: note.id });
    expect(deleted.body.result?.structuredContent).toEqual({ deleted_id: note.id, existed: true });

    const gone = await callTool("get_note", { id: note.id });
    expect(gone.body.result?.isError).toBe(true);
  });
});

describe("list_notes", () => {
  it("filters by account, case-insensitively", async () => {
    const a = testAccount("Lahore Traders");
    const b = testAccount("Multan Mart");
    const n1 = await createNote({ account: a, text: "Sent the catalogue." , kind: "email" });
    const n2 = await createNote({ account: a, text: "Met the buyer.", kind: "meeting" });
    await createNote({ account: b, text: "Left a voicemail." });

    const listed = await listAllPages({ account: a.toUpperCase(), limit: 20 });
    expect(listed.notes.map((n) => n.id).sort()).toEqual([n1.id, n2.id].sort());
    expect(listed.notes.every((n) => n.account === a)).toBe(true);
  });

  it("pages with next_cursor without skipping or repeating notes", async () => {
    const account = testAccount("Paging Co");
    const created: NoteOut[] = [];
    for (let i = 1; i <= 5; i++) {
      created.push(await createNote({ account, text: `Demo note ${i}` }));
    }
    const listed = await listAllPages({ account, limit: 2 });
    const ids = listed.notes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length); // no repeats
    expect(ids.sort()).toEqual(created.map((n) => n.id).sort()); // none skipped
    expect(listed.calls).toBeGreaterThanOrEqual(3); // 5 notes at 2 per page
  });

  it("respects the limit on a single call", async () => {
    const account = testAccount("Limit Co");
    for (let i = 1; i <= 3; i++) {
      await createNote({ account, text: `Demo note ${i}` });
    }
    const response = await callTool("list_notes", { limit: 1 });
    const page = response.body.result?.structuredContent as { notes: unknown[]; next_cursor: string | null };
    expect(page.notes.length).toBeLessThanOrEqual(1);
    expect(page.next_cursor).not.toBeNull();
  });
});

describe("validation", () => {
  const account = "Demo Validation Co";
  it.each([
    ["an empty text", { account, text: "   " }],
    ["a text over 2,000 characters", { account, text: "x".repeat(2001) }],
    ["an unknown kind", { account, text: "Hello", kind: "sms" }],
    ["a date that is not YYYY-MM-DD", { account, text: "Hello", follow_up_on: "next Friday" }],
    ["a missing account", { text: "Hello" }],
  ])("create_note rejects %s with a recoverable error", async (_label, args) => {
    const response = await callTool("create_note", args);
    expect(response.body.result?.isError).toBe(true);
  });

  it("get_note rejects an id that is not a uuid", async () => {
    const response = await callTool("get_note", { id: "abc" });
    expect(response.body.result?.isError).toBe(true);
  });

  it("list_notes rejects a limit over 50", async () => {
    const response = await callTool("list_notes", { limit: 51 });
    expect(response.body.result?.isError).toBe(true);
  });
});

describe("not found and idempotent delete", () => {
  it("get_note on an unknown id says what to do next", async () => {
    const response = await callTool("get_note", { id: crypto.randomUUID() });
    expect(response.body.result?.isError).toBe(true);
    expect(response.body.result?.content[0]?.text).toContain("list_notes");
  });

  it("deleting twice succeeds both times, matching idempotentHint", async () => {
    const note = await createNote({ account: testAccount("Delete Co"), text: "Temporary." });
    const first = await callTool("delete_note", { id: note.id });
    const second = await callTool("delete_note", { id: note.id });
    expect(first.body.result?.isError).not.toBe(true);
    expect(second.body.result?.isError).not.toBe(true);
    expect(first.body.result?.structuredContent).toEqual({ deleted_id: note.id, existed: true });
    expect(second.body.result?.structuredContent).toEqual({ deleted_id: note.id, existed: false });
  });
});

describe("routing", () => {
  it("answers 404 outside /mcp", async () => {
    const response = await exports.default.fetch("http://example.com/");
    expect(response.status).toBe(404);
  });
});
