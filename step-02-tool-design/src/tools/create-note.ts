import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { NOTE_KINDS, NoteSchema, saveNote, type Note } from "../notes-store";

const CreateNoteInput = z.object({
  account: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('The customer company the note is about, for example "Karachi Foods".'),
  text: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe('What happened or what to remember, for example "Called Ali, wants a price list on Friday."'),
  kind: z.enum(NOTE_KINDS).default("call").describe("How the contact happened. Defaults to call."),
  follow_up_on: z.iso.date().optional().describe("A follow-up date as YYYY-MM-DD, if the note needs one."),
});

export function registerCreateNote(server: McpServer): void {
  server.registerTool(
    "create_note",
    {
      title: "Save an account note",
      description:
        "Save a new sales note about a customer account, such as a call, email or meeting, with an optional follow-up date. Returns the saved note and its id. It does not change existing notes. A new note can take up to a minute to appear in list_notes.",
      inputSchema: CreateNoteInput,
      outputSchema: NoteSchema,
      // Each call adds a new note, so it is neither read-only nor safe to repeat.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ account, text, kind, follow_up_on }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        account,
        kind,
        text,
        follow_up_on: follow_up_on ?? null,
        created_at: new Date().toISOString(),
      };
      await saveNote(note);
      return {
        content: [
          {
            type: "text",
            text: `Saved note ${note.id} for ${JSON.stringify(note.account)}. It can take up to a minute to appear in list_notes.`,
          },
        ],
        structuredContent: note,
      };
    },
  );
}
