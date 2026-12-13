import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { takeReadSlotOrThrow } from "../state/rate-limit";
import * as z from "zod";
import { userStateFor } from "../state/user-state";
import type { Tenant } from "../tenant";
import { EVENT_NAMES, EVENT_TYPES, EventNameSchema } from "./catalog";
import { decodeCursor, MAX_EVENTS, type PollResult } from "./inbox";

// Step 15: the server side of the MCP Events extension (io.modelcontextprotocol/events, Beta,
// SEP-3415), poll delivery only. Checked against the extension's specification
// (github.com/modelcontextprotocol/ext-events, specification/beta/events/events.mdx):
//
//   events/list  { cursor? } -> { events: [{ name, title, description, delivery: ["poll"], inputSchema, payloadSchema }] }
//   events/poll  { name, arguments, cursor (null = from now), maxAgeMs?, maxEvents? }
//                -> { events: [{ eventId, name, timestamp, data }], cursor, truncated, hasMore, nextPollMs }
//
// Push (events/stream) needs a long-lived request per subscription, which this stateless handler
// does not hold; webhooks (events/subscribe) are ChatGPT's only mode and stay an optional extra.
// The subscription a poll creates lives in the caller's UserState (src/events/inbox.ts), named from
// the verified company and user, so it can only ever hear its own company's events.
//
// Authorization: the request was authenticated and the caller's membership re-read from D1 before
// this runs (src/index.ts), so a removed member never reaches it.
//
// Unlike Tasks (step 14), the client does NOT have to declare the extension on the request: the
// spec says a client "MAY" declare it, and a client that sends events/* has already seen the server
// advertise it. The extension needs protocol 2026-07-28 or later, so a 2025-era request is answered
// as by a server without Events: -32601 (Method not found).

function requireModern(era: "legacy" | "modern"): void {
  if (era !== "modern") throw new ProtocolError(ProtocolErrorCode.MethodNotFound, "Events need MCP protocol 2026-07-28 or later.");
}

/** The events this server offers, as events/list describes them. */
export function eventCatalog() {
  return EVENT_NAMES.map((name) => ({
    name,
    title: EVENT_TYPES[name].title,
    description: EVENT_TYPES[name].description,
    delivery: ["poll"],
    // No arguments: every subscription is to the caller's own company's events.
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: z.toJSONSchema(EVENT_TYPES[name].payload),
  }));
}

const ListParams = z.object({ cursor: z.string().max(200).optional() }).passthrough();
const PollParams = z
  .object({
    name: z.string().max(100),
    arguments: z.record(z.string(), z.unknown()).optional(),
    cursor: z.string().max(200).nullable().optional(),
    maxAgeMs: z.number().int().min(0).optional(),
    maxEvents: z.number().int().min(1).optional(),
  })
  .passthrough();

/** Unknown event name: the spec's NotFound (-32023, "an unknown event name"), with data.kind "event". */
function unknownEvent(name: string): ProtocolError {
  return new ProtocolError(-32023 as ProtocolErrorCode, `Unknown event "${name.slice(0, 60)}"`, { kind: "event" });
}

export function registerEventMethods(server: McpServer, tenant: Tenant, era: "legacy" | "modern"): void {
  server.server.setRequestHandler("events/list", { params: ListParams }, async () => {
    requireModern(era);
    // Step 16: one read slot (READ_LIMIT), after the era check so a refused request costs nothing.
    await takeReadSlotOrThrow(tenant);
    return { events: eventCatalog() };
  });

  server.server.setRequestHandler("events/poll", { params: PollParams }, async (params) => {
    requireModern(era);
    await takeReadSlotOrThrow(tenant);
    const name = EventNameSchema.safeParse(params.name);
    if (!name.success) throw unknownEvent(params.name);
    if (params.arguments !== undefined && Object.keys(params.arguments).length > 0) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "This event takes no arguments: it is always your own company's.");
    }
    // An absent cursor is the same as null ("start from now"). A cursor this server can't serve
    // (not one it issued, or from an inbox that was since emptied) is a gap, never an error: the
    // poll resets to now and answers truncated: true with a fresh cursor (spec, Cursor Lifecycle).
    let cursor: number | null = null;
    if (typeof params.cursor === "string") cursor = decodeCursor(params.cursor) ?? Number.MAX_SAFE_INTEGER;
    const owner = { orgId: tenant.orgId, userId: tenant.userId };
    const result = await userStateFor(tenant).pollEvents(owner, {
      name: name.data,
      cursor,
      maxEvents: Math.min(params.maxEvents ?? 20, MAX_EVENTS),
      ...(params.maxAgeMs !== undefined ? { maxAgeMs: params.maxAgeMs } : {}),
    });
    if (result === null) throw new ProtocolError(ProtocolErrorCode.InternalError, "Your events could not be read just now. Try again.");
    // The Durable Object RPC stub types its answer loosely; it is the PollResult pollFrom built.
    const poll = result as PollResult;
    return { events: poll.events, cursor: poll.cursor, truncated: poll.truncated, hasMore: poll.hasMore, nextPollMs: poll.nextPollMs };
  });
}
