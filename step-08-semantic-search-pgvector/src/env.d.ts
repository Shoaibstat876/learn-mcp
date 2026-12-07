// Secrets are not in wrangler.jsonc, so `wrangler types` can't see them. Declare them here.
// Locally they come from .dev.vars; in production from Wrangler secrets.
// There is no database connection string: the Worker reaches Neon only through HYPERDRIVE.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    /** Set to "off" only by the test suite, where every request shares one address. */
    AUTH_RATE_LIMIT?: string;
  }
}
