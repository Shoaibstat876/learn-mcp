import * as z from "zod";
import { TenantEnvelopeSchema } from "../tenant";
import { EventIdSchema } from "./catalog";

// Step 15: the events queue's message. It names events by id only: the consumer reads each event
// from the outbox (under row-level security, in the envelope's company), so a message can never
// carry, or forge, an event's content. Both queues are step 15's own.

export const EVENTS_QUEUE = "learn-mcp-step-15-events";
export const EVENTS_DLQ = "learn-mcp-step-15-events-dlq";

/** At most this many events per message (one order makes at most two; an import batch a few). */
export const MAX_EVENTS_PER_MESSAGE = 50;

export const EventMessageSchema = z.object({
  v: z.literal(1),
  envelope: TenantEnvelopeSchema,
  eventIds: z.array(EventIdSchema).min(1).max(MAX_EVENTS_PER_MESSAGE),
});
export type EventMessage = z.infer<typeof EventMessageSchema>;

/** What sends event messages: the EVENTS queue binding in the Worker, a fake in tests. */
export interface EventSender {
  send(message: EventMessage): Promise<void>;
}
