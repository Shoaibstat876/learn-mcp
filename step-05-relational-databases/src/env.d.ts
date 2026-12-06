// Secrets are not in wrangler.jsonc, so `wrangler types` can't see them. Declare them here.
// Locally they come from .dev.vars; in production from Wrangler secrets.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    /** Neon connection string for this step's branch. A secret: never logged, never committed. */
    DATABASE_URL: string;
    /** Set to "off" only by the test suite, where every request shares one address. */
    AUTH_RATE_LIMIT?: string;
  }
}
