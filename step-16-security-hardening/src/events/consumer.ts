import { EVENTS_BY_ID_SQL, MARK_DEAD_SQL, MARK_PUBLISHED_SQL } from "../db/events";
import { forEnvelope } from "../db/tenant-db";
import type { Outcome } from "../imports/consumer";
import { tenantKey, type PlacementLookup, type TenantEnvelope } from "../tenant";
import { EventNameSchema, type EventOccurrence } from "./catalog";
import type { DeliverOutcome } from "./inbox";
import { EventMessageSchema } from "./messages";

// Step 15: the events queue's consumer, in the same Worker as /mcp (src/index.ts routes by queue).
// Delivery is AT LEAST ONCE, so every step is safe to repeat:
//
//   1. parse the message; a malformed one is acknowledged and logged, never trusted;
//   2. read the named events from the outbox, in the ENVELOPE's company, under row-level security:
//      an id of another company's event is simply not found. Already published or dead-lettered
//      events are skipped;
//   3. read the company's CURRENT members from D1, right now: a member removed since the order
//      was recorded gets nothing (authority at delivery time);
//   4. hand each event to each member's UserState (org:<orgId>:user:<userId>), which stores it
//      only if that user subscribed, and ignores an eventId it already has (deduplication);
//   5. mark the events published. A crash between 4 and 5 only means step 4 runs again, which
//      the per-user deduplication makes harmless.
// Any failure asks for a retry; after the queue's max_retries the message goes to the events
// dead-letter queue, whose consumer marks the events dead_lettered (handleEventDeadLetter).

export interface EventConsumerDeps {
  placements: PlacementLookup;
  /** The company's current members' user ids (D1). */
  memberIds(orgId: string): Promise<string[]>;
  /** Gives one event to one member's UserState. */
  deliver(recipient: { orgId: string; userId: string }, event: EventOccurrence): Promise<DeliverOutcome>;
}

const acked = (note: string): Outcome => ({ ack: true, note });
const retry = (note: string): Outcome => ({ ack: false, note });

function code(error: unknown): string {
  return (error as { code?: string }).code ?? (error as Error).name ?? "unknown";
}

function logFields(envelope: TenantEnvelope) {
  return { tenant: tenantKey(envelope, "events"), requestId: envelope.requestId };
}

type OutboxRow = { event_id: string; name: string; data: Record<string, unknown>; created_at: Date; published: boolean; dead: boolean };

export async function handleEventMessage(body: unknown, deps: EventConsumerDeps): Promise<Outcome> {
  const parsed = EventMessageSchema.safeParse(body);
  if (!parsed.success) {
    console.error("event message refused: malformed", { issues: parsed.error.issues.length });
    return acked("malformed");
  }
  const { envelope, eventIds } = parsed.data;
  try {
    const placement = await deps.placements.placementOf(envelope.orgId);
    const rows = await forEnvelope(envelope, placement, "read", async (db) =>
      (await db.query<OutboxRow>(EVENTS_BY_ID_SQL, [envelope.orgId, eventIds])).rows,
    );
    const todo = rows.filter((row) => !row.published && !row.dead);
    if (todo.length === 0) return acked(rows.length === 0 ? "not-found" : "already-published");

    const events: EventOccurrence[] = todo.map((row) => ({
      eventId: row.event_id,
      name: EventNameSchema.parse(row.name),
      timestamp: new Date(row.created_at).toISOString(),
      data: row.data,
    }));
    const members = await deps.memberIds(envelope.orgId);
    let stored = 0;
    for (const userId of members) {
      for (const event of events) {
        if ((await deps.deliver({ orgId: envelope.orgId, userId }, event)) === "stored") stored += 1;
      }
    }
    await forEnvelope(envelope, placement, "write", (db) => db.query(MARK_PUBLISHED_SQL, [envelope.orgId, events.map((e) => e.eventId)]));
    console.log("events published", { ...logFields(envelope), events: events.length, members: members.length, stored });
    return acked("published");
  } catch (error) {
    console.error("event message will retry", { ...logFields(envelope), code: code(error) });
    return retry("failed");
  }
}

/** The message ran out of retries: its events are marked dead-lettered, so the alarm stops resending them. */
export async function handleEventDeadLetter(body: unknown, deps: Pick<EventConsumerDeps, "placements">): Promise<Outcome> {
  const parsed = EventMessageSchema.safeParse(body);
  if (!parsed.success) {
    console.error("event dead letter refused: malformed", { issues: parsed.error.issues.length });
    return acked("malformed");
  }
  const { envelope, eventIds } = parsed.data;
  try {
    const placement = await deps.placements.placementOf(envelope.orgId);
    const marked = await forEnvelope(envelope, placement, "write", async (db) => (await db.query(MARK_DEAD_SQL, [envelope.orgId, eventIds])).rowCount ?? 0);
    console.error("events dead-lettered", { ...logFields(envelope), events: marked });
    return acked("dead-lettered");
  } catch (error) {
    console.error("event dead letter will retry", { ...logFields(envelope), code: code(error) });
    return retry("failed");
  }
}
