import * as z from "zod";

// Step 15: the two business events this server emits (MCP Events extension, io.modelcontextprotocol/events).
// One Zod schema per payload gives the TypeScript type, the check before an event is recorded, and
// the payloadSchema events/list advertises. Payloads are SMALL and carry ids and totals, never full
// personal data, and they are data, never instructions (book lesson 17.7): a customer name can say
// anything, so whatever reads an event must treat its text as untrusted.

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** An event's stable id: the eventId every delivery carries, so a client can drop a copy it already has. */
export const EventIdSchema = z.string().regex(/^EVT-[0-9A-F]{32}$/);

export function newEventId(): string {
  return `EVT-${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;
}

const Money = z.string().regex(/^\d{1,12}\.\d{2}$/).describe("An amount with two decimals, as text so it is never rounded.");
const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe("A calendar month, YYYY-MM.");

/**
 * order.created: an order was recorded by create_order or submit_draft. The customer's name only
 * (no email, no address): enough to recognise the order, and list_orders has the rest.
 */
export const OrderCreatedData = z.object({
  order_ref: z.string().max(40),
  order_date: z.iso.date(),
  customer: z.string().max(120),
  total: Money,
  currency: z.string().length(3),
});
export type OrderCreatedData = z.infer<typeof OrderCreatedData>;

/**
 * sales.threshold_reached: the company's sales for a calendar month reached its threshold
 * (company_settings.sales_threshold, set by an admin with update_company_settings; 0 = off).
 * At most one per company per month, whatever later orders or threshold changes do.
 */
export const ThresholdReachedData = z.object({
  month: Month,
  total: Money,
  threshold: Money,
  currency: z.string().length(3),
});
export type ThresholdReachedData = z.infer<typeof ThresholdReachedData>;

export const EVENT_NAMES = ["order.created", "sales.threshold_reached"] as const;
export type EventName = (typeof EVENT_NAMES)[number];
export const EventNameSchema = z.enum(EVENT_NAMES);

export const EVENT_TYPES: Record<EventName, { title: string; description: string; payload: z.ZodType }> = {
  "order.created": {
    title: "Order created",
    description:
      "A sales order was recorded in your company (by create_order or submit_draft; bulk imports do not emit it). " +
      "Carries the order reference, date, customer name and total. Use list_orders for the lines.",
    payload: OrderCreatedData,
  },
  "sales.threshold_reached": {
    title: "Monthly sales threshold reached",
    description:
      "Your company's sales for a calendar month reached the threshold set in its settings (counting every order, " +
      "imports included). Sent at most once per month. A natural next step is a sales report (generate_sales_report).",
    payload: ThresholdReachedData,
  },
};

/** One delivered occurrence, as events/poll and list_recent_events show it. */
export interface EventOccurrence {
  eventId: string;
  name: EventName;
  timestamp: string;
  data: Record<string, unknown>;
}

/** The dedupe key that makes an event unique in its company (migration 0013). */
export function dedupeKey(name: "order.created", orderRef: string): string;
export function dedupeKey(name: "sales.threshold_reached", month: string): string;
export function dedupeKey(name: EventName, part: string): string {
  return `${name}:${part}`;
}
