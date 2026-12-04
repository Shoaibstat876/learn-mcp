# Step 00: Readiness Check — Notes

Not graded. Status (2026-12-04): **Readiness check complete; committed (a0d6fe9), tagged `step-00-done` and pushed to my fork.**

## Environment

| Tool | Version | How it was verified |
| --- | --- | --- |
| Node.js | v24.23.0 | Portable runtime, put first on PATH for each command's process only. A fresh process afterwards still resolved the system Node v22.14.0, and the runtime folder is not in the permanent User or Machine PATH |
| npm | 11.21.3 | Bundled with the portable runtime |
| Git | 2.47.1.windows.1 | |
| Wrangler | 4.171.0 | Engine range checked first (`node >=22.12.0`), then run with `npx --yes wrangler@4.171.0 --version` |

**npm configuration (verified, process-level only).** The cache was set to a project-specific folder outside the repo (`Tools\npm-cache\learn-mcp`), and the Wrangler download went there, not to the default user cache. `userconfig` pointed to a file that does not exist, so my personal `~/.npmrc` was not read. The `globalconfig` file in the runtime folder does not exist. There is no `.npmrc` in the repo, and the registry is the public `https://registry.npmjs.org/`. This isolates npm's cache and config files for these commands. It is not full system isolation: other tools, such as Wrangler, still keep their own settings in my user profile.

**Claude connector restrictions (verified).** A project-local `.claude/settings.local.json` denies the `filesystem`, `gcal`, `claude-in-chrome` and `computer-use` MCP servers in this folder only. It is excluded from git through `.git/info/exclude`, so the official `.gitignore` is unchanged. After the file was created, Claude Code removed those servers' tools from the session and marked them "Denied by a permission rule". Global Claude settings and other projects were not changed. Other connectors, such as context7 and the built-in browser, are still available and are used only to read documentation.

Fork: `origin` points to my fork of learn-mcp, `upstream` to panaversity/learn-mcp, branch `main`.

## Readiness checks

Key: **Executed** means I ran the practical test myself. **Assisted** means I wrote the theory answer with AI help. **Pending** means the check is not finished.

| # | Check | Passed? | How | What I read |
| --- | --- | --- | --- | --- |
| 1 | Git and GitHub | Yes | Executed: fork, clone and remotes verified; read the NOTES.md diff, committed `a0d6fe9`, tagged `step-00-done` and pushed in GitHub Desktop; commit and tag verified on `origin` | — |
| 2 | The terminal | Yes | Executed: set `STOCKROOM_ENV` in PowerShell and it printed `dev`; a newly opened window printed nothing. Explanation (process-level variables don't carry into a new process) assisted | To revisit: 13.2, field guide F0 |
| 3 | Reading TypeScript | Yes (assisted) | All three answers assisted | To revisit: 14.4, 14.5, 14.8 |
| 4 | HTTP, JSON and APIs | Yes | Executed: `curl.exe -i` returned `HTTP/1.1 200 OK`, `content-type: application/json; charset=utf-8` and `"default_branch": "main"`. The 404 and Bearer-header answers were assisted | To revisit: 14.7 |
| 5 | SQL basics | Yes (assisted) | Query prediction and the foreign key answer assisted | To revisit: 19.2, 19.3 |
| 6 | Keeping secrets safe | Yes | Executed: found `.gitignore` lines 11 to 13 (`.dev.vars`, `.dev.vars.*`, `!.dev.vars.example`). The `.dev.vars`, `wrangler secret put` and rotate-first answers were assisted | To revisit: 17.8, field guide F6 |
| 7 | Working with Claude | Yes | Executed: manual approval mode, a plan before each action, no commits or pushes by Claude, project-local deny rules shown to block the out-of-scope connectors, and the `build-mcp-server` skill answered the deployment-model question (a remote server over Streamable HTTP) without editing files | — |

## Reflection

- **What I learned:** How to isolate a Node.js runtime, use temporary environment variables, inspect HTTP responses and protect configuration secrets.
- **What was hard and how I got past it:** Understanding runtime isolation and TypeScript validation. I used practical tests, documentation and AI-assisted explanations.
- **What I will learn next on my own:** TypeScript validation, SQL queries and building a remote MCP server using Streamable HTTP.
