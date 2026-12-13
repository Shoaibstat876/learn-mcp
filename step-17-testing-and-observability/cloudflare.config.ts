import { bindings, defineConfig, exports, triggers } from "cf/config";
// Imported as a module (not a path string) so `cf workers types` can type the Durable Object,
// the Workflow and the default handler from the real classes.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 16: this file replaces wrangler.jsonc (converted with `cf migrate`, then checked by hand).
// Step 17 (Phase C1): copied from step 16. Every resource ID below is a placeholder (all zeros; the
// enterprise Hyperdrive ends in 1 so the two stay distinct) until Step 17's own resources are
// created, so nothing here can reach an earlier step's database, cache or queue.
//
// Secrets (BETTER_AUTH_SECRET, and from step 16 REQUEST_STATE_HMAC_KEY) are never in this file: you set them in your own terminal with
// `npx cf workers secrets update <NAME>`, and locally they come from .dev.vars (git-ignored).
//
// D1 migrations: cf has no `migrations_dir` setting. Apply migrations/ with
//   npx cf d1 migrations apply <database-id> --dir migrations --local   (local first)
// cf d1 commands are REMOTE unless they say --local, the opposite of Wrangler.

export default defineConfig({
	worker: {
		name: "learn-mcp-step-17",
		compatibilityDate: "2026-12-13",
		entrypoint,
		// Step 17: Workers Logs and traces (OBSERVABILITY.md). Every request is sampled (1 = 100%):
		// one learner's traffic is far inside the included 50 GB a month, and a sampled-out request
		// would have no trace to show. Lower headSamplingRate before real traffic. Query strings are
		// redacted, because OAuth redirects carry codes in them.
		observability: {
			enabled: true,
			redactQueryString: true,
			logs: {
				enabled: true,
				headSamplingRate: 1,
			},
			traces: {
				enabled: true,
				headSamplingRate: 1,
			},
		},
		// Step 12 and 15: this Worker consumes its own four queues. A queue has one consumer, so each
		// name is step 17's own: a name shared with an earlier step would take that step's messages.
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-17-order-imports",
				deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
				maxBatchSize: 2,
				maxBatchTimeout: 5,
				maxConcurrency: 2,
				maxRetries: 3,
				retryDelay: 10,
			}),
			triggers.queue({
				name: "learn-mcp-step-17-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 10,
				retryDelay: 60,
			}),
			triggers.queue({
				name: "learn-mcp-step-17-events",
				deadLetterQueue: "learn-mcp-step-17-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 2,
				maxConcurrency: 2,
				maxRetries: 3,
				retryDelay: 10,
			}),
			triggers.queue({
				name: "learn-mcp-step-17-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 10,
				retryDelay: 60,
			}),
		],
		env: {
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-17.shoaibstar876.workers.dev"),
			EMBEDDER: bindings.text("bge-m3"),
			// Declared, never valued here: in production they are Worker secrets, and locally `npm run dev`
			// reads them from .dev.vars. The Vite plugin takes only DECLARED secrets from .dev.vars, so
			// without these two lines local dev starts with no BETTER_AUTH_SECRET (13 December 2026).
			BETTER_AUTH_SECRET: bindings.secret(),
			REQUEST_STATE_HMAC_KEY: bindings.secret(),
			// Better Auth's data (users, sessions, OAuth clients, companies, members), used only for auth.
			DB: bindings.d1({
				name: "learn-mcp-step-17-auth",
				id: "9f079eb6-87bf-4c2a-bb7e-d17bace2f217",
			}),
			// The business data on Neon's step-17 branch, as the connector role (no BYPASSRLS), with
			// query caching OFF: a cache keys on the SQL text, not on the company set in the
			// transaction (book lesson 19.9). Locally the tests and `npm run dev` pass a direct
			// connection through CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>, read from
			// git-ignored files. Never put a local connection string here: it would hold a password.
			HYPERDRIVE: bindings.hyperdrive({
				id: "8c7e0cd53d754c74a2bc01b48b00c90d",
			}),
			// The enterprise tier's own database (stockroom_enterprise), reached only through the
			// tenant router (src/db/tenant-db.ts).
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "b39d67f0af704989b5621642355561e1",
			}),
			// Per-company settings cache (step 07); keys always start org:<orgId>:.
			SETTINGS_KV: bindings.kv({
				id: "cc48a61997ff4d5184de4ffcc644caef",
			}),
			ORDER_IMPORTS: bindings.queue({
				name: "learn-mcp-step-17-order-imports",
			}),
			EVENTS: bindings.queue({
				name: "learn-mcp-step-17-events",
			}),
			// Step 11: per-user state, one object per org:<orgId>:user:<userId>. Kept as an env binding
			// (cf migrate suggests ctx.exports) so the code is unchanged from step 15.
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-17",
				exportName: "UserState",
			}),
			// Step 13: the sales-report Workflow, in this same Worker.
			SALES_REPORTS: bindings.workflow({
				name: "learn-mcp-step-17-sales-report",
				worker: "learn-mcp-step-17",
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
				name: "learn-mcp-step-17-sales-report",
			}),
		},
	},
});
