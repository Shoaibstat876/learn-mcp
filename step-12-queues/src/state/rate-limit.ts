import type { Tenant } from "../tenant";
import { userStateFor, WRITE_LIMIT } from "./user-state";

/** What a tool returns when the user has used up their write calls for the minute. */
export interface RateLimited {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError: true;
}

/**
 * Step 11: the per-user write limit. Every write tool calls this FIRST and returns its result
 * unchanged if it isn't null. The count lives in the user's own UserState object, so it is exact:
 * two parallel calls can't both take the last slot.
 *
 * The error is written for the model: what happened, when to try again, and that retrying sooner
 * won't work (a bare "429" makes models retry at once).
 */
export async function writeLimitError(tenant: Pick<Tenant, "orgId" | "userId">): Promise<RateLimited | null> {
  const slot = await userStateFor(tenant).takeWriteSlot();
  if (slot.allowed) return null;
  const s = slot.retryAfterSeconds;
  return {
    content: [
      {
        type: "text",
        text:
          `Rate limit reached: you can make at most ${WRITE_LIMIT} changes per minute, and nothing was done this time. ` +
          `Try again in ${s} second${s === 1 ? "" : "s"}; retrying sooner will fail the same way. Read-only tools still work.`,
      },
    ],
    isError: true,
  };
}
