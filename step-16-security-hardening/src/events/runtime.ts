import { env } from "cloudflare:workers";
import { companyMemberIds } from "../auth";
import { neonPlacements } from "../db/tenant-db";
import { userStateFor } from "../state/user-state";
import type { TenantEnvelope } from "../tenant";
import type { EventConsumerDeps } from "./consumer";
import type { EventSender } from "./messages";
import type { EventWatcher } from "./outbox";

// Step 15: the real bindings behind the events code. Tools and consumers use these; tests pass
// their own sender, watcher or deliverer to see exactly what happens.

/** The EVENTS queue binding (cloudflare.config.ts). */
export const eventSender: EventSender = {
  async send(message) {
    await env.EVENTS.send(message, { contentType: "json" });
  },
};

/** The acting user's own UserState: where a write's events are watched until they are published. */
export function eventWatcherFor(envelope: Pick<TenantEnvelope, "orgId" | "userId">): EventWatcher {
  const state = userStateFor(envelope);
  return {
    watchEvents: (watchId, owner, ids) => state.watchEvents(watchId, owner, ids),
    settleEventWatch: (watchId, recorded) => state.settleEventWatch(watchId, recorded),
  };
}

export const eventConsumerDeps: EventConsumerDeps = {
  placements: neonPlacements,
  memberIds: companyMemberIds,
  deliver: (recipient, event) => userStateFor(recipient).deliverEvent(recipient, event),
};
