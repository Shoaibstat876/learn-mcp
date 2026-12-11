import { bindings, defineConfig, exports, triggers } from "cf/config";
// Imported as a module (not a path string) so `cf workers types` can type the Durable Object,
// the Workflow and the default handler from the real classes.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 16: this file replaces wrangler.jsonc (converted with `cf migrate`, then checked by hand).
// Every ID below is an all-zero placeholder until Step 16's own resources are created, so nothing
// here can reach an earlier step's database, cache or queue.
//
// Secrets (BETTER_AUTH_SECRET, and from step 16 REQUEST_STATE_HMAC_KEY) are never in this file: you set them in your own terminal with
// `npx cf workers secrets update <NAME>`, and locally they come from .dev.vars (git-ignored).
//
// D1 migrations: cf has no `migrations_dir` setting. Apply migrations/ with
//   npx cf d1 migrations apply <database-id> --dir migrations --local   (local first)
// cf d1 commands are REMOTE unless they say --local, the opposite of Wrangler.

export default defineConfig({
	worker: {
		name: "learn-mcp-step-16",
		compatibilityDate: "2026-12-11",
		entrypoint,
		observability: {
			logs: {
				enabled: true,
			},
		},
		// Step 12 and 15: this Worker consumes its own four queues. A queue has one consumer, so each
		// name is step 16's own: a name shared with an earlier step would take that step's messages.
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-16-order-imports",
				deadLetterQueue: "learn-mcp-step-16-order-imports-dlq",
				maxBatchSize: 2,
				maxBatchTimeout: 5,
				maxConcurrency: 2,
				maxRetries: 3,
				retryDelay: 10,
			}),
			triggers.queue({
				name: "learn-mcp-step-16-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 10,
				retryDelay: 60,
			}),
			triggers.queue({
				name: "learn-mcp-step-16-events",
				deadLetterQueue: "learn-mcp-step-16-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 2,
				maxConcurrency: 2,
				maxRetries: 3,
				retryDelay: 10,
			}),
			triggers.queue({
				name: "learn-mcp-step-16-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 10,
				retryDelay: 60,
			}),
		],
		env: {
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-16.shoaibstar876.workers.dev"),
			EMBEDDER: bindings.text("bge-m3"),
			// Better Auth's data (users, sessions, OAuth clients, companies, members), used only for auth.
			DB: bindings.d1({
				name: "learn-mcp-step-16-auth",
				id: "00000000-0000-0000-0000-000000000000",
			}),
			// The business data on Neon's step-16 branch, as the connector role (no BYPASSRLS), with
			// query caching OFF: a cache keys on the SQL text, not on the company set in the
			// transaction (book lesson 19.9). Locally the tests and `npm run dev` pass a direct
			// connection through CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>, read from
			// git-ignored files. Never put a local connection string here: it would hold a password.
			HYPERDRIVE: bindings.hyperdrive({
				id: "00000000000000000000000000000000",
			}),
			// The enterprise tier's own database (stockroom_enterprise), reached only through the
			// tenant router (src/db/tenant-db.ts).
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "00000000000000000000000000000000",
			}),
			// Per-company settings cache (step 07); keys always start org:<orgId>:.
			SETTINGS_KV: bindings.kv({
				id: "00000000000000000000000000000000",
			}),
			ORDER_IMPORTS: bindings.queue({
				name: "learn-mcp-step-16-order-imports",
			}),
			EVENTS: bindings.queue({
				name: "learn-mcp-step-16-events",
			}),
			// Step 11: per-user state, one object per org:<orgId>:user:<userId>. Kept as an env binding
			// (cf migrate suggests ctx.exports) so the code is unchanged from step 15.
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-16",
				exportName: "UserState",
			}),
			// Step 13: the sales-report Workflow, in this same Worker.
			SALES_REPORTS: bindings.workflow({
				name: "learn-mcp-step-16-sales-report",
				worker: "learn-mcp-step-16",
				exportName: "SalesReportWorkflow",
			}),
			AI: bindings.ai({}),
		},
		exports: {
			// Replaces Wrangler's `migrations: [{ new_sqlite_classes: ["UserState"] }]`.
			UserState: exports.durableObject({
				storage: "sqlite",
			}),
			SalesReportWorkflow: exports.workflow({
				name: "learn-mcp-step-16-sales-report",
			}),
		},
	},
});
