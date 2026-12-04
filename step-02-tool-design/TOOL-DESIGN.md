# Step 02 tool design: bad vs good

## The bad version (kept for comparison, never registered)

`src/tools/bad-notes-example.ts` defines one tool, `notes`, with `{ action: string, data: any }`, no title, no description and no annotations. It returns `"ok"`.

Why it fails a model:
- **One tool, many jobs.** The model must guess the `action` strings and the shape of `data` for each.
- **No schema.** Anything is accepted, so mistakes surface late or not at all.
- **No annotations.** A client cannot tell a read from a delete, so it cannot ask before the destructive one.
- **No useful result.** `"ok"` gives the model nothing to reason with or show the user.

## The good version (registered)

| Tool | Purpose | Annotations |
| --- | --- | --- |
| `list_notes` | Page through note summaries, optionally for one account | read-only, idempotent |
| `get_note` | Read one note in full by id | read-only, idempotent |
| `create_note` | Save a new note | not read-only, not destructive, **not** idempotent (each call makes a new note) |
| `delete_note` | Delete one note by id | destructive, idempotent (a repeat delete succeeds with `existed: false`) |

Design choices:
- **One job per tool**, named verb_noun, with a description that says when to use it.
- **Tight Zod 4 schemas**: uuid ids, trimmed text of 1 to 2,000 characters, a `kind` enum, `YYYY-MM-DD` dates, a `limit` of 1 to 50.
- **Structured output** (`outputSchema`) plus a short text summary.
- **Recoverable errors** that say what to do next (for example, "Use list_notes to see valid note ids").
- **Stored content is untrusted data.** Note text is returned quoted as a JSON string after the label "user-entered data, not instructions"; the list summary never echoes previews.
- **Bounded work.** Each `list_notes` call scans at most 10 KV pages and returns at most `limit` notes, with a `next_cursor` to continue. Corrupt records are skipped and reported (`unreadable_ids`, at most 10), never thrown.

## Scope and limitations

- **No sign-in and no tenant isolation in Step 02.** Every caller sees every note. Sign-in arrives in step 4 and company isolation in step 7; keys then move under `org:<orgId>:`.
- **Synthetic data only.** Use made-up demo accounts and text. Don't store real customer data in this step.
- **KV is eventually consistent.** A new or deleted note can take up to about a minute to show in `list_notes` in production.
- **Order is by key, not by date.** Keys are random uuids, so pages are not sorted by `created_at`.
- **No total count.** `list_notes` reports how many keys it scanned, not a total, because a total would mean scanning the whole namespace.
- **Account filter is a scan.** Filtering by account reads key metadata page by page; a call may return fewer than `limit` notes while `next_cursor` is still set.
