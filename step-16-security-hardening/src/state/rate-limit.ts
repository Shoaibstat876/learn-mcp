import { ProtocolError, type ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { Tenant } from "../tenant";
import { READ_LIMIT, userStateFor, WRITE_LIMIT } from "./user-state";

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

/** Step 16: the read-limit message, written for the model like the write one. */
function readLimitText(s: number): string {
  return (
    `Rate limit reached: you can make at most ${READ_LIMIT} reads per minute, and nothing was read this time. ` +
    `Try again in ${s} second${s === 1 ? "" : "s"}; retrying sooner will fail the same way.`
  );
}

/**
 * Step 16: the per-user read limit, for read TOOLS. Every read tool calls this first and returns
 * its result unchanged if it isn't null, exactly like writeLimitError. Reads and writes have
 * separate counters in the same UserState object.
 */
export async function readLimitError(tenant: Pick<Tenant, "orgId" | "userId">): Promise<RateLimited | null> {
  const slot = await userStateFor(tenant).takeReadSlot();
  if (slot.allowed) return null;
  return { content: [{ type: "text", text: readLimitText(slot.retryAfterSeconds) }], isError: true };
}

/**
 * Step 16: the JSON-RPC error code for a read refused by the limit, on protocol methods (tasks/get,
 * events/list, events/poll, skills and screens), which have no tool result to put a message in.
 * The spec defines no rate-limit code, so this is a server-defined one from the -32000 range;
 * data.retryAfterSeconds says when to try again.
 */
export const READ_LIMITED_CODE = -32029 as ProtocolErrorCode;

/** Step 16: takes a read slot for a protocol method, or throws the read-limit error. */
export async function takeReadSlotOrThrow(tenant: Pick<Tenant, "orgId" | "userId">): Promise<void> {
  const slot = await userStateFor(tenant).takeReadSlot();
  if (slot.allowed) return;
  throw new ProtocolError(READ_LIMITED_CODE, readLimitText(slot.retryAfterSeconds), { retryAfterSeconds: slot.retryAfterSeconds });
}
