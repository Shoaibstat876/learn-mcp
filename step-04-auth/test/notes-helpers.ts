import { expect } from "vitest";
import { noteKey } from "../src/notes-store";
import { callTool, defaultUser } from "./mcp";

// Synthetic demo data only. Each test uses its own random account name, so tests that share
// the local KV store never see each other's notes when they filter by account.
export function testAccount(label: string): string {
  return `Demo ${label} ${crypto.randomUUID().slice(0, 8)}`;
}

/** The KV key a note with this id has for this file's default user (for writing bad records directly). */
export async function defaultUserKey(id: string): Promise<string> {
  return noteKey(await defaultUser(), id);
}

export interface NoteOut {
  id: string;
  account: string;
  kind: string;
  text: string;
  tags: string[];
  follow_up_on: string | null;
  created_at: string;
}

export interface NotesPageOut {
  notes: { id: string; account: string; preview: string }[];
  next_cursor: string | null;
  scanned_keys: number;
  unreadable_count: number;
  unreadable_ids: string[];
}

export async function createNote(args: Record<string, unknown>): Promise<NoteOut> {
  const response = await callTool("create_note", args);
  expect(response.body.result?.isError).not.toBe(true);
  return response.body.result?.structuredContent as unknown as NoteOut;
}

/** Follows next_cursor to the end, checking every page respects the limit. */
export async function listAllPages(args: { account?: string; tag?: string; limit: number }): Promise<{
  notes: NotesPageOut["notes"];
  unreadableIds: string[];
  calls: number;
}> {
  const notes: NotesPageOut["notes"] = [];
  const unreadableIds: string[] = [];
  let cursor: string | undefined;
  let calls = 0;
  do {
    const response = await callTool("list_notes", cursor === undefined ? args : { ...args, cursor });
    expect(response.body.result?.isError).not.toBe(true);
    const page = response.body.result?.structuredContent as unknown as NotesPageOut;
    expect(page.notes.length).toBeLessThanOrEqual(args.limit);
    notes.push(...page.notes);
    unreadableIds.push(...page.unreadable_ids);
    cursor = page.next_cursor ?? undefined;
    calls++;
    expect(calls).toBeLessThan(200); // a guard against a cursor that never ends
  } while (cursor !== undefined);
  return { notes, unreadableIds, calls };
}
