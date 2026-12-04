import { describe, expect, it } from "vitest";
import { callTool } from "./mcp";
import { listAllPages, testAccount, type NoteOut } from "./notes-helpers";

describe("stateless server with shared KV storage", () => {
  it("handles 20 concurrent create_note calls, each saved as its own note", async () => {
    const account = testAccount("Concurrent Co");
    const texts = Array.from({ length: 20 }, (_, i) => `Concurrent demo note ${i + 1}`);

    // All 20 requests are in flight at once, through the real /mcp endpoint.
    const responses = await Promise.all(texts.map((text) => callTool("create_note", { account, text })));

    const notes = responses.map((response, i) => {
      expect(response.status).toBe(200);
      expect(response.body.id).toBe(response.id);
      expect(response.body.result?.isError).not.toBe(true);
      const note = response.body.result?.structuredContent as unknown as NoteOut;
      expect(note.text).toBe(texts[i]);
      return note;
    });
    expect(new Set(notes.map((n) => n.id)).size).toBe(20);

    // Each note is readable back by id from storage, not from any server's memory.
    const reads = await Promise.all(notes.map((note) => callTool("get_note", { id: note.id })));
    reads.forEach((read, i) => expect(read.body.result?.structuredContent).toEqual(notes[i]));

    const listed = await listAllPages({ account, limit: 50 });
    expect(listed.notes.length).toBe(20);
  });
});
