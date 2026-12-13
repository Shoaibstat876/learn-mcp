import { cloudflare } from "@cloudflare/vite-plugin";
import { bindings } from "cf/config";
import { defineConfig } from "vite";

// `cf build`, `cf dev` and `cf deploy` build the Worker with Cloudflare's Vite plugin, which reads
// cloudflare.config.ts. The widgets are built separately (scripts/build-widgets.ts, configFile: false).

// Local dev answers on this origin, and the OAuth issuer and audience must match it. With
// cloudflare.config.ts a text binding is not overridden by .dev.vars (only declared secrets are),
// so `npm run dev` sets it here. Only the dev server (`serve`) does this: a build or deploy keeps
// the production URL from cloudflare.config.ts.
const LOCAL_ORIGIN = "http://localhost:8787";

export default defineConfig(({ command }) => ({
	plugins: [
		cloudflare({
			// Workers AI has no local emulator, so by default `npm run dev` reaches the AI binding through
			// a remote proxy session, which needs a cf sign-in. STOCKROOM_DEV_LOCAL_ONLY=1 turns remote
			// bindings off: the server starts with no Cloudflare sign-in, and only search by meaning fails.
			remoteBindings: process.env.STOCKROOM_DEV_LOCAL_ONLY !== "1",
			config:
				command === "serve"
					? (loaded) => ({
							...loaded,
							worker: { ...loaded.worker, env: { ...loaded.worker?.env, BETTER_AUTH_URL: bindings.text(LOCAL_ORIGIN) } },
						})
					: undefined,
		}),
	],
	// Keep Wrangler's old local port, so LOCAL_ORIGIN is the origin the dev server really answers on.
	server: { port: 8787, strictPort: true },
}));
