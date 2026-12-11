import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// `cf build`, `cf dev` and `cf deploy` build the Worker with Cloudflare's Vite plugin, which reads
// cloudflare.config.ts. The widgets are built separately (scripts/build-widgets.ts, configFile: false).
export default defineConfig({
	plugins: [cloudflare()],
	// Keep Wrangler's old local port: .dev.vars sets BETTER_AUTH_URL=http://localhost:8787, and the
	// OAuth issuer and audience must match the origin the dev server really answers on.
	server: { port: 8787, strictPort: true },
});
