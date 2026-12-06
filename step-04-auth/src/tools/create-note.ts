import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { MAX_TAGS, NOTE_KINDS, NoteSchema, saveNote, TagSchema, type Note } from "../notes-store";
import type { Tenant } from "../tenant";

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
  tags: z
    .array(TagSchema)
    .max(MAX_TAGS)
    .optional()
    .describe('Up to 5 labels for grouping notes, for example ["pricing", "follow-up"].'),
  follow_up_on: z.iso
    .date()
    .optional()
    .describe("A follow-up date as YYYY-MM-DD, if the note needs one. It is stored with the note; no reminder is sent."),
});

export function registerCreateNote(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "create_note",
    {
      title: "Save an account note",
      description:
        "Save a new sales note, visible only to you, about a customer account, such as a call, email or meeting, with optional tags and an optional follow-up date. Returns the saved note and its id. It does not change existing notes. A new note can take up to a minute to appear in list_notes.",
      inputSchema: CreateNoteInput,
      outputSchema: NoteSchema,
      // Each call adds a new note, so it is neither read-only nor safe to repeat.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ account, text, kind, tags, follow_up_on }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        account,
        kind,
        text,
        tags: [...new Set(tags ?? [])], // drop repeated tags
        follow_up_on: follow_up_on ?? null,
        created_at: new Date().toISOString(),
      };
      await saveNote(tenant, note);
      // No resources/list_changed notice since step 04: the SDK's notifier reaches every
      // listener on this Worker copy, from any company. See src/index.ts.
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
