# Observability: what this server records, and what it never records

Step 17 adds structured logs and trace spans to every MCP tool call, every refused request, both queue paths and the report Workflow. This file says what each record holds, how one request is followed into its background work, what logging and tracing cost, and what is still only verified offline.

**Status.** Implemented and verified offline: `test/offline/observability.test.ts` (18 tests) runs the real server in the Workers runtime and checks every record shape below. **Not yet verified live:** no deploy has been made, so no log or trace has been seen in Workers Logs or the trace view. The live check is in `DEPLOY-CHECKLIST.md`.

## Where the code is

| File | What it does |
| --- | --- |
| `src/observability/log.ts` | Builds every record. Pure: fixed fields, each value checked (ids, codes, a closed list of error types), anything that fails a check becomes `"invalid"`. `emit` never throws. |
| `src/observability/trace.ts` | `withSpan` and `activeSpanIds` over Cloudflare's tracing API (`cloudflare:workers`). If tracing is missing or throws, the work runs exactly as before. |
| `src/observability/tool-calls.ts` | Wraps `server.registerTool` once, so every tool call gets a span and one `tool_call` record, and also logs input-validation errors, which the MCP SDK rejects before any tool callback runs. |
| `src/observability/queue.ts` | Wraps each queue consumer: one span and one `queue_message` record per message. |
| `src/server.ts`, `src/index.ts` | Install the wrappers; log refused requests (`request_refused`). |
| `src/db/tenant-db.ts` | One `db.transaction` span per tenant transaction. |
| `src/reports/start.ts`, `src/reports/workflow.ts` | A span around `workflow.create`; one `workflow_run` record when a run starts. |

The audit log (step 16, Neon `audit_log`) is unchanged. It is the record of who did what. These logs are for operating the server, and a tool call writes exactly one audit entry as before. Tests check that the audit entries are identical with and without logging, including when the log sink throws.

## The records

Every record is one JSON line written with `console.log`, so Workers Logs indexes each field.

**`tool_call`**, one per tool call that reached a tool callback or failed input validation:

| Field | Value |
| --- | --- |
| `tool` | The tool's name. |
| `orgId`, `userId`, `requestId` | From the verified tenant (step 7), never from tool input. |
| `traceId` | The Workers trace id, when the request is traced. |
| `durationMs` | Wall time of the call. Can read 0 for work without I/O (see Limits). |
| `outcome` | `ok`, `pending` (waiting for a confirmation), `refused` or `error`. |
| `errorType` | One of `validation`, `scope`, `role`, `rate_limit`, `confirmation`, `database`, `tool_error`, `exception`; absent on success. |
| `code` | A short error code (for example `ECONNRESET`) for an exception; never its message. |

**`request_refused`**, when a request is stopped before any tool runs: `reason` is `scope` (the token lacks the scope, answered with a 403 challenge), `membership_gone` (removed from the company) or `tenant_unavailable` (the tenant could not be resolved), plus the operation and ids.

**`queue_message`**, one per consumed message: `queue`, `orgId`, `requestId`, `producerTraceId`, `traceId`, `attempts`, `durationMs`, `outcome` (`ack` or `retry`) and a short `note`.

**`workflow_run`**, once when a report run starts: `workflow`, `runId`, `orgId`, `requestId`, `producerTraceId`, `traceId`.

## What is never logged

Records are built field by field from fixed names; nothing is copied in whole. So these never appear, and tests check the dangerous ones by searching the log lines:

- tool arguments (a test sends a secret-looking note and checks it is absent), tool results and model text;
- tokens, `Authorization` headers, API keys, `BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_KEY`, connection strings;
- email addresses (a role-refusal test checks the address and the token are absent), names, customer records;
- approval URLs and confirmation tokens;
- error messages, which can quote data; only the error type and a short code are kept.

Query strings in request URLs are redacted by Workers itself (`redactQueryString: true` in `cloudflare.config.ts`), because OAuth redirects carry codes in them.

## Spans

| Span | Where | Attributes |
| --- | --- | --- |
| `tools/call <tool>` | every tool call | `mcp.tool.name`, `tenant.org_id`, `request.id`; status `error` when the tool returns an error |
| `db.transaction` | every tenant transaction | `db.system`, `db.binding`, `db.access` (read or write), `tenant.org_id` |
| `queue.send order-imports`, `queue.send events` | producers | `messaging.system`, `messaging.destination.name`, batch size |
| `queue.consume <queue>` | consumers | messaging attributes, delivery attempts, `tenant.org_id`, `request.id`, the producer's trace id |
| `workflow.create sales-report` | starting a report | `workflow.name`, `tenant.org_id`, `request.id` |

A failed span records only the error's class name, never its message.

## Following one request into its background work

Trace context does not cross a queue or a Workflow, so a request and the work it starts are **separate traces**. They are joined in two ways:

1. **By id, always.** The tenant envelope that every queue message and Workflow run already carries (`orgId`, `userId`, `requestId`) now also carries the producer's `traceId` and `spanId`. The consumer logs them as `producerTraceId` and the same `requestId`, so a search for one `requestId` finds the tool call, the queue message and the run.
2. **By span link, where supported.** The consumer span adds a link to the producer's span (`link.kind: producer`). Linking depends on Cloudflare's tracing API, which is in open beta; if it is missing, the ids in (1) still join the traces.

Malformed trace ids in an envelope are dropped, never trusted, and do not reject the message. Envelopes from before step 17 still parse.

The report Workflow logs a record instead of opening a span, because a Workflow invocation can be replayed and may never settle, which would leave a span open.

## Sampling and cost

`cloudflare.config.ts` samples every request (`headSamplingRate: 1`) for both logs and traces. At one learner's traffic this stays inside the included allowance, and a sampled-out request would have no trace to show during grading. The figures read from Cloudflare's observability pricing during this phase: 50 GB of logs and traces a month included, then USD 0.25 per GB; 10 GB-month of storage included, then USD 0.10; 7 days of retention. Before real traffic, recheck the pricing page and lower `headSamplingRate` (for example to 0.1), because traces are in open beta and their pricing may change.

## Limits (honest)

- Tracing is in **open beta**: span and attribute names may change, and the API is used defensively.
- Workers reports time spent without I/O as 0 ms (a Spectre mitigation), so `durationMs` and span lengths measure I/O-bound time.
- Traces are not propagated to outside services (Neon, the Claude API).
- A validation error is logged but **not audited**: the MCP SDK rejects invalid input before any tool callback runs, so the step 16 audit wrapper never sees it. That is unchanged step 16 behaviour, recorded here rather than changed.

## Looking at it once deployed (awaiting live verification)

The step README uses `npx cf o11y telemetry query` for logs, traces and metrics and `npx cf observability tail` for live logs. Check their options with `npx cf --help` at deploy time. Useful queries: all records for one `requestId`; `event = "tool_call" AND outcome = "error"` grouped by `errorType`; `event = "queue_message" AND outcome = "retry"`.
