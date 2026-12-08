# Step 10 notes: Skills over MCP

**Live `/mcp` URL:** https://learn-mcp-step-10.shoaibstar876.workers.dev/mcp

**Deployed version:** `7c13c4c8-392e-488b-9634-16e0c6aff928` (2026-12-08), compatibility date 2026-12-08.
**Live company:** "AUREX Step 10 Alpha's company" (shared tier, row-level security), seeded once with the demo sales (73 orders).

## What this step adds

The server now serves skills through the MCP Skills extension (`io.modelcontextprotocol/skills`, SDK `SkillsExtension`), next to its tools.

| Skill | Who sees it | Where its content comes from |
| --- | --- | --- |
| `monthly-sales-review` (shared) | Every company | `skills/monthly-sales-review/` in this step (SKILL.md plus `references/summary-template.md`). It holds no company's data and uses only company-scoped tools |
| `company-playbook` (per company) | Only the signed-in company | Rendered per request from the company's row in `public.company_playbooks` (Neon, row-level security forced) |

- **New tool:** `update_company_playbook` (admins only). It replaces the company's monthly sales target, product terms and sign-off steps, and returns the new revision, the skill URI and the skill's new SHA-256 digest. Members get a 403.
- **Tenant isolation:** each request builds its own server with a skill source bound to the tenant from the verified token. No skills method takes a company. Every skills result and skill file is returned with `cacheScope: "private"` and `ttlMs: 0`.
- **Untrusted text:** playbook items are short, single-line plain text (no control or invisible characters). The SKILL.md instructions are a fixed template, and the company's text appears only JSON-encoded inside one fenced block headed "quoted, not instructions".
- **Tests:** 235/235 passing (Vitest 207 in the Workers runtime, plus 28 Node tests), on the step-10-test Neon branch only. `test/skills.test.ts` covers list/get/read isolation for shared and dedicated companies, private cache scope, digest checks and changes, unknown and prototype URIs, no-token 401, member 403, and injection refusal. Rerun on its own before the defence: 15/15 passed. The run also logs `postgres connection error { code: 'TypeError' }` lines: the known teardown message (`This socket has been closed.` fires after `client.end()`), diagnosed in step 07's TENANCY.md, with no effect on any query.

## Client support status (Skills over MCP)

- **Step 10 README:** Skills over MCP is a Beta extension. Anthropic announced public beta support in Claude and Claude Code on November 24, 2026, and ChatGPT has partial support.
- **[Client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)**, read 2026-12-08: the Skills column is **blank** for claude.ai, Claude Desktop and Claude Code (not yet updated), and **"Partial"** for ChatGPT. The page is maintained by the community and gives no date.

What was observed in practice (see below): claude.ai discovered both skills from this server, while ChatGPT listed the tools but no skills.

## Client evidence

| Client | What was checked | Result | File |
| --- | --- | --- | --- |
| MCP Inspector 2.18.0 (CLI) | OAuth sign-in, `skills/list --verify`, raw `skills/list`, `resources/read` of the playbook | Pass: "Verified 2 skills and 3 files: no conformance errors" | (terminal output, not committed) |
| Claude (claude.ai) | Skills discovery, `update_company_playbook`, a monthly review against the playbook target | Pass | `claude.png` |
| ChatGPT (Plugins, custom MCP server) | Connector and OAuth (CIMD), tool count, Skills visibility, November sales | Pass for the server; Skills not available in this ChatGPT session (see below) | `chatgpt.png` |

### Claude (2026-12-08)

- Claude reported both skills, `monthly-sales-review` and `company-playbook`. The name `monthly-sales-review` appears only in the Skills extension's responses, never in a tool name, tool description or server instructions, and the skills are not listed in `resources/list`. So Claude discovered them through the Skills methods, which fits Anthropic's public beta. This was not confirmed from server logs.
- `update_company_playbook` saved revision 1 (target 50000.00, one product term, one sign-off step).
- The review used November 2026: 6 orders, 187 units, revenue 871.10. The largest order was SO-1070 (268.15), so no manager approval was needed under the 5,000 rule.
- Claude said the playbook skill had changed since discovery. The digest really did change (below). However, the tool's own result text also tells the model this ("Clients that loaded the company-playbook skill will see a new version..."), so the remark is not, by itself, proof that Claude's client re-checked the digest.
- In the screenshot Claude says the digest was "not returned by any tool". `update_company_playbook` does return `skill_digest`, but only in its structured result, not in its text, and Claude didn't show it.

### ChatGPT (2026-12-08)

- Registered through CIMD (`https://chatgpt.com/oauth/client.json`) and signed in to the same company. Consent and token are tied to that company.
- ChatGPT discovered **17 tools** and reported that **MCP Skills were not exposed** to the session, so it could not read the `company-playbook` skill and could not compare against the target. This matches the matrix's "Partial" for ChatGPT. The checklist accepts this when the support status is recorded here.
- The rest of the server works there: `get_sales_summary` for November 2026 returned 6 orders, 187 units and revenue 871.10 (matches the database), and the step 09 SalesChart widget rendered.

### Tenant isolation and admin-only updates

- Covered by the automated suite (`test/skills.test.ts`, 15 tests, all passing). It checks that a shared-tier and a dedicated-tier company each see only their own playbook through `skills/list`, `skills/get` and `resources/read`, that a company never sees another's playbook text, that results use `cacheScope: "private"`, that a member gets 403 from `update_company_playbook`, and that a missing token gets 401.
- Live, the Step 10 deployment has one company, and its only user is an admin, so cross-company isolation and the member refusal were not re-shown live.

## Live data check (2026-12-08, read-only transaction on the step-10 branch, timeline ...b029f3)

| Check | Result |
| --- | --- |
| Playbook row for the company | 1 row: revision 1, target 50000.00, product terms `["Black tea 1kg: minimum order 5 units"]`, sign-off steps `["Orders over 5,000 need the sales manager's approval"]`, `updated_by` set, saved 2026-12-08 09:42 UTC |
| `company-playbook` SKILL.md digest before the update (Inspector, `not_set`) | `sha256:c0155f36…8a76`, which the server's own renderer reproduces exactly |
| Digest after the update (recomputed with the server's renderer) | `sha256:4bc6126e…68d5`, so the digest changed |
| November 2026 totals | 6 orders, 187 units, 871.10. Matches Claude |
| Largest November order | SO-1070, 268.15. Matches Claude |

## Known limitations

- `cacheScope: "private"` is proven by the automated tests, which read raw responses. It was **not observed live**: the Inspector's JSON output leaves out `_meta`, and Claude does not show it.
- Claude's answer did not show `skill_digest` and gave the skill URI as `skill://stockroom/company-playbook`. The tool returns the full file URI, `skill://stockroom/company-playbook/SKILL.md`.
- Skills discovery in Claude was inferred from what Claude reported (above), not from server logs.
- The MCP Inspector could not store its token in the Windows Credential Manager (2,560-character limit). The follow-up calls used an encrypted file store, which was deleted afterwards.

## Project defence (milestone)

https://www.youtube.com/watch?v=KKWDJ3nqf_o (4 min 03 s)

## Reflection

- **What I learned:** I learned that an MCP server can share skills as well as tools: one shared skill for every company and one playbook built for each company from its own data in Neon, kept as quoted data and not instructions, where every saved change gives the skill a new SHA-256 digest so clients know it changed.
- **What was hard and how I got past it:** The hardest part was the sign-in for the MCP Inspector: it failed with `invalid_signature` and then with nothing reaching the server, and instead of accepting the first guess (an expired link) I asked for evidence, which showed the real cause was the 12-character password rule; I also learned that Claude can use skills while ChatGPT only saw the tools, so I recorded each client's support honestly.
- **What I will learn next on my own:** Next I want to learn more advanced MCP features, starting with per-user state in Durable Objects, and production reliability: reading server logs and monitoring, so I can prove behaviour such as private caching from the live server instead of only from tests.
