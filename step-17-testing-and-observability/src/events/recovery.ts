import { EVENTS_BY_ID_SQL } from "../db/events";
import { forEnvelope } from "../db/tenant-db";
import type { PlacementLookup } from "../tenant";
import { WATCH_GIVE_UP_MISSING_MS, type EventWatch } from "./inbox";
import type { EventSender } from "./messages";

// Step 15: what the UserState alarm does with one write's events (src/state/user-state.ts).
// It runs with no request and no user present, so recovery never waits for the user to come back.
// It only READS the outbox (under row-level security, in the envelope's company) and re-sends ids;
// delivery itself, and marking events published, stay with the queue consumer.
//
//   some recorded events are neither published nor dead-lettered  -> send them again ("resent")
//   none pending, but an UNCONFIRMED candidate is still missing and the write is under
//   WATCH_GIVE_UP_MISSING_MS old                                    -> its transaction may still be
//                                                                      running: check again ("waiting")
//   otherwise (all delivered or dead-lettered, or missing for good) -> forget the watch ("done")
//
// It throws when the database or the queue cannot be reached; the alarm then tries again later.

export type RecheckOutcome = "done" | "waiting" | "resent";

export async function recheckEvents(watch: EventWatch, placements: PlacementLookup, sender: EventSender, now: number): Promise<RecheckOutcome> {
  const placement = await placements.placementOf(watch.envelope.orgId);
  const rows = await forEnvelope(watch.envelope, placement, "read", async (db) =>
    (await db.query<{ event_id: string; published: boolean; dead: boolean }>(EVENTS_BY_ID_SQL, [watch.envelope.orgId, watch.eventIds])).rows,
  );
  const pending = rows.filter((row) => !row.published && !row.dead).map((row) => row.event_id);
  if (pending.length > 0) {
    await sender.send({ v: 1, envelope: watch.envelope, eventIds: pending });
    return "resent";
  }
  const found = new Set(rows.map((row) => row.event_id));
  const missing = watch.eventIds.filter((id) => !found.has(id));
  if (missing.length > 0 && !watch.confirmed && now - watch.firstSeen < WATCH_GIVE_UP_MISSING_MS) return "waiting";
  return "done";
}
