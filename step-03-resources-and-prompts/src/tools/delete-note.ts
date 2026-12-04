import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { notesListChanged } from "../change-notices";
import { deleteNote } from "../notes-store";

const DeleteNoteInput = z.object({
  id: z.uuid().describe("The id of the note to delete, as returned by list_notes or create_note."),
});

const DeleteNoteOutput = z.object({
  deleted_id: z.uuid(),
  existed: z.boolean().describe("False when there was no note with this id, so nothing changed."),
});

export function registerDeleteNote(server: McpServer): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete one saved account note by its id. This cannot be undone. If you don't have the id, use list_notes first. Deleting a note that is already gone changes nothing.",
      inputSchema: DeleteNoteInput,
      outputSchema: DeleteNoteOutput,
      // Destructive, but idempotent: a repeat call leaves the same end state (the note is gone)
      // and reports existed: false instead of failing.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const existed = await deleteNote(id);
      if (existed) {
        notesListChanged(); // a repeat delete changes nothing, so it sends no notice
      }
      const text = existed
        ? `Deleted note ${id}.`
        : `There was no note ${id}, so nothing was deleted. Use list_notes to see valid note ids.`;
      return { content: [{ type: "text", text }], structuredContent: { deleted_id: id, existed } };
    },
  );
}
