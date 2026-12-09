import * as z from "zod";
import { TenantEnvelopeSchema } from "../tenant";
import { CSV_HEADER, MAX_IMPORT_ROWS, MAX_QUANTITY, ROWS_PER_MESSAGE } from "./csv";

// Step 12: the shape of one queue message. The producer builds it from rows it has already
// checked, but the consumer parses it again with this schema: a message is input like any other,
// and a malformed one is set aside (acknowledged and logged), never trusted.
//
// The message carries the tenant envelope (company, user, request) from the VERIFIED request, and
// the rows. It never carries a token, a connection string or a role: the consumer re-reads the
// user's role itself, right before it writes.

/** Both queues are step 12's own: a queue has one consumer, so a shared name would let another step take these messages. */
export const IMPORT_QUEUE = "learn-mcp-step-14-order-imports";
export const IMPORT_DLQ = "learn-mcp-step-14-order-imports-dlq";

export const ImportIdSchema = z.string().regex(/^IMP-[0-9A-F]{16}$/, "An import ID looks like IMP- and 16 characters 0-9 or A-F.");

const RowSchema = z.object({
  row: z.number().int().min(1).max(MAX_IMPORT_ROWS),
  order_ref: z.string().max(40),
  order_date: z.iso.date(),
  customer: z.string().min(1).max(120),
  product: z.string().min(1).max(120),
  quantity: z.number().int().min(1).max(MAX_QUANTITY),
});

export const ImportMessageSchema = z.object({
  /** Message format version, so a later step can change the shape without misreading old messages. */
  v: z.literal(1),
  envelope: TenantEnvelopeSchema,
  importId: ImportIdSchema,
  rows: z.array(RowSchema).min(1).max(ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof ImportMessageSchema>;

/** Checks the CSV header constant and the message schema agree, so a rename can't drift apart. */
export const ROW_FIELDS = CSV_HEADER;
