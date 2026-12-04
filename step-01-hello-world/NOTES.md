# Step 01: Hello World — Notes

**Live MCP URL:** https://learn-mcp-step-01.shoaibstar876.workers.dev/mcp

Status (2026-12-04): deployed, verified with the MCP Inspector, and called successfully from Claude and ChatGPT. Commit, tag and push pending.

## What I built

A minimal remote MCP server on Cloudflare Workers, Streamable HTTP at `/mcp`, with two read-only tools:

- `greet`: takes a required `name` (trimmed, 1–100 characters) and returns a greeting as text and `structuredContent`.
- `get_time`: takes an optional IANA `timezone` (default `UTC`) and returns the current time. An unknown zone returns a recoverable `isError` result instead of throwing.

## Choices I made

- **Stateless by design.** `createMcpHandler` (from `agents/mcp/server`) is built once at module level; its factory, `createServer()`, builds a new `McpServer` for every request. Nothing about a request is kept in module scope, so any Worker copy can answer any request (the 2026-07-28 spec has no sessions).
- **MCP SDK v2** (`@modelcontextprotocol/server` 2.4.0, the exact peer dependency of `agents` 0.34.1), never the v1 `@modelcontextprotocol/sdk`.
- **One Zod 4 schema per input and output**, giving the TypeScript type, the runtime check and the JSON Schema.
- **Annotations:** both tools are `readOnlyHint` and `openWorldHint: false`. `greet` is also `idempotentHint`; `get_time` is not, because its answer changes every second. ChatGPT reads `readOnlyHint` and skips write confirmations.
- **Pinned versions:** agents 0.34.1, @modelcontextprotocol/server 2.4.0, zod 4.6.7, wrangler 4.171.0, typescript 7.0.2 (type-check only), vitest 5.1.2, @cloudflare/vitest-plugin 1.10.3, vite 8.4.1 (a required peer of Vitest), @types/node 24.19.4.

## How to run, test and deploy

Use Node 24.22.1 or later. From `step-01-hello-world/`:

    npm install
    npm run typecheck   # wrangler types && tsc && tsc -p test
    npm test            # Vitest in the Workers runtime
    npm run dev         # local server at http://127.0.0.1:8787/mcp
    npm run deploy      # publishes learn-mcp-step-01 to workers.dev

Inspect the local or live server:

    npx @modelcontextprotocol/inspector@2.17.0 --cli <URL>/mcp --protocol-era modern --method tools/list

## Evidence (4 December 2026)

| Check | Result |
| --- | --- |
| Typecheck | exit 0 |
| Tests | 8/8 passed, including 20 concurrent `tools/call greet` requests through `/mcp`, each answered with its own id and name |
| Local Inspector | `tools/list --strict` (no portability problems), `greet`, `get_time` (Karachi, default UTC, invalid zone → `isError`), legacy-protocol `tools/list` |
| Deploy | `learn-mcp-step-01`, version `fd7f9368-36a3-4046-b98a-6e94e2ee482f`, 137.65 KiB gzip, no bindings, free plan |
| Live endpoint | `tools/list` and `greet` passed in both the 2026-07-28 and legacy protocols; `GET /` → 404 |
| Claude | Custom connector "AUREX MCP - Step 01": the model called `greet` with `{"name": "Shoaib"}` and returned "Hello, Shoaib! Welcome to Stockroom." (`claude.png`) |
| ChatGPT | Custom MCP plugin "AUREX MCP - Step 01": "Tool call successful", `greet` with `{"name": "Shoaib"}` returned `{"greeting": "Hello, Shoaib! Welcome to Stockroom."}` (`chatgpt.png`) |

## What would break with one shared McpServer

If all requests used the same MCP server instance, concurrent requests could interfere through shared mutable state. Creating a fresh instance for each request helps prevent this. Cloudflare Workers may also handle requests in different instances, so we cannot depend on in-memory state being preserved.

## Reflection

- **What I learned:** I learned how to build and deploy a stateless MCP server on Cloudflare Workers and connect the same server to Claude and ChatGPT. Each request receives a fresh MCP server instance.
- **What was hard and how I got past it:** The main challenges were setting up an isolated Node.js 24 environment, resolving dependencies, authenticating Wrangler and finding the custom connector settings. I overcame these through step-by-step verification and AI-assisted troubleshooting.
- **What I will learn next on my own:** I will practise writing Zod schemas independently and improve my understanding of MCP tool design, validation and error handling before Step 02.
