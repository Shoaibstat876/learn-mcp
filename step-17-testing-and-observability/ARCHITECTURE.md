# Architecture rules: Stockroom MCP server, Step 17

Coding agents write most of this server's code, and nobody reads every line. So the boundaries that keep one company's data away from another's are written down here and **checked by a script on every push** (book lesson 15.10). Each rule was decided by the project owner on 13 December 2026 (Phase C2 approval, decisions A1 to A5).

- **The check:** `scripts/check-architecture.sh`, run with `npm run check:architecture` (Windows Git Bash or Linux), and by the Step 17 CI workflow on every push.
- **Exit codes:** 0 when every rule holds, 1 when a rule is broken (each violation printed as `[rule] file:line: text` with the fix), 2 when the check itself could not run. Exit 2 is a failure too.
- **Fails closed:** a missing folder or file, a search error, or an allowed file that no longer matches its own rule (the "positive check", which catches a blind search) all stop the check with exit 2.
- **Its own tests:** `test-node/architecture.test.ts` checks a clean copy of `src/` passes, every rule fails on a planted violation with the right `file:line`, and a missing folder, a failing grep and a grep that never matches each give exit 2. The violations are planted in a temporary copy only.
- **Scope:** `src/` only, the Worker's runtime code. `scripts/` (migration runner, seeders) and `test/`, `test-node/` legitimately open their own database connections as the branch owner. They never run inside the Worker, and their own guards are in `scripts/targets.ts` and `scripts/ci-database.ts`.
- **Changing a rule:** change this file and the script in a commit of their own, never in the same commit as the code the rule governs (README, "Architecture is the control").

## A1. Only the tenant database module imports a database driver

| | |
| --- | --- |
| Rule | In `src/`, only `src/db/tenant-db.ts` imports `pg` (or `pg/*`, `pg-pool`, `pg-native`, `postgres`, `@neondatabase/*`), whether by `import`, `import type`, dynamic `import()` or `require`. |
| Why | `tenant-db.ts` is the only place that opens a transaction and sets the company (A2). A tool with its own driver could run SQL with no tenant set, and only row-level security would stand between it and every company's rows. |
| Allowed elsewhere | `scripts/`, `test/`, `test-node/` (outside the Worker; see Scope). |
| Fix when it fails | Use `forTenant(tenant, access, work)` or, in a queue consumer, `forEnvelope(...)`. |
| Cannot catch | A re-export of `pg` from `tenant-db.ts`; a module name built at run time; an import statement split over lines. |

## A2. Only the tenant database module manages transactions and the tenant setting

| | |
| --- | --- |
| Rule | In `src/`, a string starting `BEGIN`, `COMMIT`, `ROLLBACK`, `START TRANSACTION` or `END TRANSACTION`, and any `set_config`, appear only in `src/db/tenant-db.ts`. |
| Why | One tool call is one transaction, with `set_config('app.tenant_id', $1, true)` as its first statement, so the company setting is local to that transaction and never left on a pooled connection. |
| Allowed elsewhere | Savepoints inside the managed transaction: `ROLLBACK TO SAVEPOINT` and `RELEASE SAVEPOINT` (the import consumer rolls back one bad row this way, `src/imports/consumer.ts`). |
| Fix when it fails | Put the work inside `forTenant`; for per-row recovery, use a savepoint. |
| Cannot catch | SQL text assembled from pieces (`"COM" + "MIT"`), or a transaction statement on a line that also contains an allowed savepoint statement. |

## A3. Durable Object names and KV keys come from the tenant helpers

| | |
| --- | --- |
| Rule | (a) A Durable Object is opened only in `src/state/user-state.ts`, and only as `idFromName(tenantObjectName(...))`; `idFromString`, `newUniqueId` and `getByName` are not used. (b) The `org:` key prefix is written only in `src/tenant.ts`. (c) A file that calls a KV binding (`*_KV.get/put/delete/list`) must build keys with `tenantKey(...)`. |
| Why | Every object name and key starts with the company from the verified token (`org:<orgId>:...`), so two companies can never share state. |
| Allowed elsewhere | None in `src/`. |
| Fix when it fails | Use `tenantObjectName(tenant)` or `tenantKey(tenant, ...)` from `src/tenant.ts`. |
| Cannot catch | Part (c) checks the file, not each call: a file that uses `tenantKey` once could still pass a hand-built key to another KV call. A key built elsewhere and passed in as a variable. |

## A4. Tool inputs never carry the company or the acting user

| | |
| --- | --- |
| Rule | In `src/tools/`, no Zod field named `orgId`, `org_id`, `userId`, `user_id`, `tenantId`, `tenant_id`, `companyId`, `company_id`, `organizationId`, `organization_id`, `actorId` or `actor_id`. |
| Why | The company and the user come only from the verified token (`tenantFrom(ctx)`). A tool that accepted them as input would let a caller act as another company. |
| Allowed elsewhere | Internal message envelopes (`TenantEnvelopeSchema` in `src/tenant.ts`, carried by queue messages and Workflow parameters), which are built from the verified request, never from tool input. Domain identifiers that are not the acting company or user (an order reference, an import ID) are fine. |
| Fix when it fails | Read `tenantFrom(ctx)` inside the tool. |
| Cannot catch | A field with another name, a schema built outside `src/tools/`, or a JSON Schema written by hand. The cross-tenant suite covers behaviour at run time. |

## A5. Each secret is read only by its own module

| | |
| --- | --- |
| Rule | `BETTER_AUTH_SECRET` appears only in `src/auth/`; `REQUEST_STATE_HMAC_KEY` only in `src/security/confirmations.ts`. Both are also declared in `src/env.d.ts`, which holds types only. |
| Why | A secret read in one place can be reviewed, rotated and kept out of logs in one place. |
| Allowed elsewhere | `src/env.d.ts` (type declarations). |
| Fix when it fails | Call the module's function (`auth`, `confirmationCodec`) rather than reading the secret. |
| Cannot catch | A secret read through a computed property (`env[name]`), or copied into another variable inside the allowed module and exported. |

## The deliberate failure (README, Build step 6)

On 13 December 2026 (UTC 13:13:58), with the clean code passing, `import pg from "pg";` was appended to `src/tools/list-orders.ts`. The check failed with exit 1 and `[A1 database driver] src/tools/list-orders.ts:147: import pg from "pg";`. The file was restored from a copy at once: its SHA-256 matched the original, and the check passed again. The change was never committed. NOTES.md has the full output.
