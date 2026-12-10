import { forTenant } from "../db/tenant-db";
import { toEnvelope, type Tenant } from "../tenant";
import { OrderProblem, recordOrder, type CreateOrderArgs, type Created } from "../tools/create-order";
import type { EventSender } from "./messages";
import {
  abandonPlan,
  armEvents,
  planEvents,
  publishAfterCommit,
  readEventSettings,
  recordOrderCreated,
  recordThresholds,
  type EventWatcher,
} from "./outbox";
import { eventSender, eventWatcherFor } from "./runtime";

// Step 15: create_order and submit_draft record an order through here, so both emit the same two
// events from the same transaction (src/events/outbox.ts explains the four moves). The bulk import
// consumer records its orders itself and emits only sales.threshold_reached (plan decision 4).

export interface OrderEventPorts {
  sender?: EventSender;
  watcher?: EventWatcher;
}

/**
 * Records one order and its events. Throws OrderProblem (nothing recorded), EventsNotReady
 * (nothing recorded) or a database error (nothing recorded, or, if COMMIT's answer was lost,
 * recorded with its events, which the alarm then publishes).
 */
export async function recordOrderWithEvents(tenant: Tenant, args: CreateOrderArgs, orderDate: string, ports: OrderEventPorts = {}): Promise<Created> {
  const envelope = toEnvelope(tenant);
  const watcher = ports.watcher ?? eventWatcherFor(tenant);
  const plan = planEvents([orderDate.slice(0, 7)], true);
  await armEvents(envelope, plan, watcher);
  let outcome: { created: Created; recorded: string[] };
  try {
    outcome = await forTenant(tenant, "write", async (db) => {
      const created = await recordOrder(db, tenant.orgId, args, orderDate);
      const settings = await readEventSettings(db, tenant.orgId);
      const order = await recordOrderCreated(db, envelope, plan, created, settings);
      const thresholds = await recordThresholds(db, envelope, plan, settings);
      return { created, recorded: [...(order === null ? [] : [order]), ...thresholds] };
    });
  } catch (error) {
    // An input problem rolled the transaction back for certain, so there is nothing to watch. For
    // any other error the transaction may still have committed: the watch stays for the alarm.
    if (error instanceof OrderProblem) await abandonPlan(plan, watcher);
    throw error;
  }
  await publishAfterCommit(envelope, plan, outcome.recorded, ports.sender ?? eventSender, watcher);
  return outcome.created;
}
