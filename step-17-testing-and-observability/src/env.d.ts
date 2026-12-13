// Secrets are not in cloudflare.config.ts, so `cf workers types` can't see them. Declare them here.
// Locally they come from .dev.vars; in production from Worker secrets (npx cf workers secrets update).
// There is no database connection string: the Worker reaches Neon only through HYPERDRIVE.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    /**
     * Step 16: the HMAC key that seals confirmations (src/security/confirmations.ts), at least 32
     * bytes. Optional in the type so a missing key is handled: every confirmed tool then refuses.
     */
    REQUEST_STATE_HMAC_KEY?: string;
    /** Set to "off" only by the test suite, where every request shares one address. */
    AUTH_RATE_LIMIT?: string;
  }
}
