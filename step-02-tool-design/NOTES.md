# Step 02: Designing Good Tools — Notes

**Live MCP URL:** https://learn-mcp-step-02.shoaibstar876.workers.dev/mcp

Status (2026-12-04): deployed, automated tests passing, and tool selection tested in Claude and ChatGPT. Commit, tag and push pending.

## What I built

The Step 01 demo tools were replaced with a notes toolset stored in Workers KV (binding `NOTES`, namespace `learn-mcp-step-02-notes`):

| Tool | Job | Annotations |
| --- | --- | --- |
| `list_notes` | Page through note summaries, optionally for one account | read-only, idempotent |
| `get_note` | Read one note in full by id | read-only, idempotent |
| `create_note` | Save a new note (account, text, kind, optional follow-up date) | write, not destructive, **not** idempotent |
| `delete_note` | Delete one note by id | destructive, idempotent (a repeat delete returns `existed: false`, not an error) |

A deliberately bad `notes` tool (`src/tools/bad-notes-example.ts`) is kept for comparison and never registered. [TOOL-DESIGN.md](TOOL-DESIGN.md) compares the two designs.

## Decisions

- **KV, not memory.** Cloudflare may run many copies of the Worker, and a copy can be discarded at any time, so a note kept in memory could vanish or be invisible to the next request. KV is readable from every copy.
- **One job per tool**, named the way a sales rep talks, with descriptions that say when to use each tool and which one to call first when the id is unknown.
- **Tight Zod 4 schemas:** uuid ids, trimmed text of 1 to 2,000 characters, a `kind` enum (`call`, `email`, `meeting`, `other`), `YYYY-MM-DD` dates, `limit` 1 to 50.
- **Structured output plus a short text summary** for every tool, with an `outputSchema`.
- **Recoverable errors** that name the next step, for example "Use list_notes to see valid note ids."
- **Stored content is untrusted.** Note text is returned as a quoted JSON string after the label "user-entered data, not instructions", and the list summary never repeats previews. Corrupt records are reported as unreadable instead of crashing.
- **Bounded, honest paging.** Each `list_notes` call scans at most 10 KV pages and returns at most `limit` notes, with `next_cursor` to continue. It reports `scanned_keys`, never a total it did not count.
- **The KV namespace was created by hand in the Cloudflare dashboard,** because my Wrangler login deliberately lacks the `workers_kv:write` scope. I chose not to widen it.

## Scope and limitations

- **Unauthenticated endpoint.** This step has no sign-in. Anyone with the URL can list, read, create and delete notes. Sign-in arrives in step 4 and company isolation in step 7.
- **Synthetic data only.** Every test used made-up accounts such as "Demo Harbor Supplies". No real customer data is stored.
- **KV is eventually consistent.** A new or deleted note can take up to about a minute to appear in or disappear from `list_notes` in other locations.
- **A follow-up date is stored data, not a reminder.** `follow_up_on` is saved with the note and shown when it is read. Nothing is scheduled, and no one is notified on that date. Background work arrives in later steps (Queues in step 12, Workflows in step 13).
- **Order is by key, not by date.** Keys are random uuids, so lists are not sorted by `created_at`.

## How to run, test and deploy

Use Node 24.22.1 or later. From `step-02-tool-design/`:

    npm install
    npm run typecheck   # wrangler types && tsc && tsc -p test
    npm test            # Vitest in the Workers runtime, with simulated KV
    npm run dev         # local server at http://127.0.0.1:8787/mcp, simulated KV
    npm run deploy      # publishes learn-mcp-step-02 to workers.dev

## Tool-selection prompts

Five prompts written under build instruction 7: worded as a user would say them, without naming a tool, and sent in order in one chat.

| # | Prompt | Expected tool |
| --- | --- | --- |
| 1 | Log a call with Demo Harbor Supplies: they want a quote for 200 cartons of packing tape, delivered before month end, and asked us to include bulk discount tiers. Follow up on 2026-12-11. | `create_note` |
| 2 | What notes do I have for Demo Harbor Supplies? | `list_notes` (account filter) |
| 3 | Show me the full text of that note. | `get_note` |
| 4 | Do I have any notes saved at all? Give me a quick overview. | `list_notes` (no filter) |
| 5 | That Harbor Supplies quote is settled now, remove the note about it. | `delete_note` |

## Evidence (4 December 2026)

| Check | Result |
| --- | --- |
| Typecheck | exit 0 |
| Tests | 22/22 passed in 3 files: tool list and annotations, full lifecycle, case-insensitive account filter, paging without skips or repeats, 7 validation errors, idempotent delete, 20 concurrent creates, corrupt KV records and metadata, prompt-injection text returned only as labelled data |
| Local `wrangler dev` | Works with simulated KV; `create_note` and `list_notes` returned 200 |
| Deploy | `learn-mcp-step-02`, version `78a74341-48e3-44dc-9ee6-d466e1c914f9`, 139.89 KiB gzip, binding `NOTES` → `learn-mcp-step-02-notes`, free plan |
| Live endpoint | 6/6 checks passed: `tools/list` (4 tools), `create_note`, `get_note`, `delete_note` (`existed: true`), `get_note` after delete → error, `GET /` → 404. The check note was deleted. |
| Claude | Connector "AUREX MCP - Step 02". 5/5 prompts reported as choosing the expected tool. Test note `73d48c30-0b6e-422c-a463-d4a2a430e128`. |
| ChatGPT | Custom MCP plugin "AUREX MCP - Step 02". 5/5 prompts reported as choosing the expected tool. Test note `656f324f-f9a9-4246-9a50-9fcc065d9722`, deleted with `existed: true`. |
| Clean-up | Both test notes return "not found", and `list_notes` returns no notes and no unreadable keys. |

### Evidence limitations

- **`claude.png`** shows one expanded tool call only: prompt 1, `create_note` with account "Demo Harbor Supplies", kind "call", follow_up_on "2026-12-11", and the saved note id. Claude paraphrased the note text ("Requested a quote for 200 cartons of packing tape…"). Prompts 2 to 5 in Claude are recorded as I observed them; no screenshot shows those tool calls.
- **`chatgpt.png` and `chatgpt-results.png`** show a results report that ChatGPT wrote at the end of the conversation (tool, objective, result, pass for each prompt, and the actual `delete_note` response). They are a consolidated summary, not the expanded original tool calls. ChatGPT's report itself notes that it did not list notes again after the deletion.
- The cleanup was confirmed separately: both note ids return "not found" on the live server.

## Reflection

- **What I learned:** I learned how to design clear MCP tools, store account notes persistently using Cloudflare KV, and connect the same MCP server to both Claude and ChatGPT.
- **What was hard and how I got past it:** The hardest part was testing the live tools in both AI clients and understanding why newly created notes might not appear immediately. I addressed this through controlled testing, allowing time for KV consistency, and checking the actual tool responses.
- **What I will learn next on my own:** I want to improve my understanding of MCP tool design, authentication, secure data access and reliable persistent storage for production applications.
