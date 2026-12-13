**Live `/mcp` URL:** _not deployed yet (Phases C2 and D1 are local only)_

# Step 17 notes: Testing, evals and observability

Status on 13 December 2026: **implemented, and verified locally and in GitHub Actions (run [49127043201](https://github.com/Shoaibstat876/learn-mcp/actions/runs/49127043201)) on disposable Postgres; not verified on Neon, not deployed, no eval run.** The plan, the new tests and the requirement matrix are in `TEST-PLAN.md`; logging and tracing are in `OBSERVABILITY.md`; the rules are in `ARCHITECTURE.md`.

## Tests (2026-12-13, local)

| Suite | Command | Result |
| --- | --- | --- |
| Typecheck (Worker, tests, widgets, scripts, evals) | `npm run typecheck` | exit 0 |
| Architecture check | `npm run check:architecture` | exit 0, rules A1 to A5 pass |
| Offline Workers runtime | `vitest run --config vitest.offline.config.ts` | 22 files, 228/228 passed, exit 0 (209 in Phase C1, +19 new) |
| Node, no database | the `node --test` part of `npm run test:ci` | 12 files, 104/104 passed, exit 0 (51 in Phase C1, 95 in C2, +9 in D1) |
| Database integration | `npm run test:db:local` (disposable Postgres, pgvector 0.8.2 on PostgreSQL 17.10, the image CI pins) | 24 files, 324/324 passed, none skipped, exit 0. Tenant isolation, from the JSON report: `test/tenancy/cross-tenant.test.ts` 26/26, `test/tenant-isolation.test.ts` 16/16, `test/data-matrix.test.ts` 7/7 and `test/connector-role.test.ts` 13/13 (62 tests in the four files CI requires; separate files, all inside the 324) |
| 10 database Node tests (`migrate`, `dates-and-identity`) | the same command | 10/10 passed, exit 0 |
| GitHub Actions, run [49127043201](https://github.com/Shoaibstat876/learn-mcp/actions/runs/49127043201) (commit cb4a1ed) | push to `step-17-testing-and-observability` | both jobs passed: typecheck, architecture check, offline 228/228, Node 104/104, database 324/324 (24 files, none skipped) and 10/10, from the job logs and the uploaded report |
| On Neon (`step-17-test`) | `npm test` | **not run**: no Neon branch yet (a spending decision). Disposable Postgres is not Neon: see TEST-PLAN.md section 2 |

Totals: 666 test executions, 634 unique tests (32 run in both the offline and the database suites).

## The deliberate failure (README, Build step 6)

On 2026-12-13 at 13:13:58 UTC I added `import pg from "pg";` at the end of `src/tools/list-orders.ts` (line 147) and ran the check. It printed:

```text
[A1 database driver] src/tools/list-orders.ts:147:import pg from "pg";
      Only src/db/tenant-db.ts may import a database driver. Use forTenant(...) or forEnvelope(...) from src/db/tenant-db.ts instead.
architecture check: FAILED, 1 violation(s) of ARCHITECTURE.md (rules A1 to A5).
```

Exit code 1. The file was restored from a copy (the same SHA-256 as before the edit), and the check passed again with exit 0. The edit was never committed.

## Database timeouts (decision D5)

- **Adopted:** a 10-second connect timeout on the tenant database client (`src/db/timeouts.ts`), with a Node test that a server which accepts the connection and never answers is given up on.
- **Not adopted:** a 30-second statement timeout. The connector role already has `statement_timeout = 5s` and `idle_in_transaction_session_timeout = 15s` (migration 0005, checked by `test/sales-tools.test.ts`), so 30 seconds would loosen it. Scripts and migrations keep their own 15-second connect timeout.

## Evals

The eval set, scorer and harness are built (`evals/`). **No eval has been run**, because a run costs money and is not yet approved. With no `--run` the harness prints the plan and a worst-case cost; it makes no call.

## Reflection

_To be written by me, in my own words, after the step is finished._

- **Learned:**
- **Hard:**
- **Next on my own:**
