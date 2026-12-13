import type { Outcome } from "../imports/consumer";
import { TenantEnvelopeSchema } from "../tenant";
import { consoleSink, elapsedMs, emit, queueMessageRecord, type LogSink } from "./log";
import { activeSpanIds, withSpan } from "./trace";

// Step 17: one span and one log line for each queue message a consumer handles (src/index.ts).
//
// The consumer runs in its OWN trace, started by the runtime for the queue batch. The message's
// tenant envelope carries the sending request's requestId and trace ids, so the log line records
// both traces (producerTraceId and traceId) and the span links to the sender's span where the
// runtime supports links. That is correlation between two traces, not one distributed trace.
//
// Only fields the envelope schema accepts are read, and a message that fails it is still passed to
// the handler unchanged (the handler decides what to do with a malformed message, as in Step 12):
// observing a message never changes how it is handled.

type Handler = (body: unknown, message: Message<unknown>) => Promise<Outcome>;

function envelopeOf(body: unknown) {
  const parsed = TenantEnvelopeSchema.safeParse((body as { envelope?: unknown } | null | undefined)?.envelope);
  return parsed.success ? parsed.data : undefined;
}

/** The handler's outcome note, if it is a short code; anything else is logged as "other". */
const noteOf = (outcome: Outcome) => (/^[A-Za-z0-9_.-]{1,40}$/.test(outcome.note) ? outcome.note : "other");

export function observeQueueMessages(queue: string, handle: Handler, sink: LogSink = consoleSink): Handler {
  return (body, message) => {
    const startedAt = Date.now();
    const envelope = envelopeOf(body);
    return withSpan(
      `queue.consume ${queue}`.slice(0, 64),
      {
        attributes: {
          "messaging.system": "cloudflare_queues",
          "messaging.destination.name": queue,
          "messaging.message.delivery_attempts": message.attempts,
          "tenant.org_id": envelope?.orgId,
          "request.id": envelope?.requestId,
          "producer.trace_id": envelope?.traceId,
        },
        linkTo: { traceId: envelope?.traceId, spanId: envelope?.spanId },
        statusOf: (outcome) => ((outcome as Outcome).ack ? "ok" : "error"),
      },
      async () => {
        let outcome: Outcome;
        try {
          outcome = await handle(body, message);
        } catch (error) {
          emit(sink, queueMessageRecord({ queue, orgId: envelope?.orgId, requestId: envelope?.requestId, producerTraceId: envelope?.traceId, traceId: activeSpanIds()?.traceId, attempts: message.attempts, durationMs: elapsedMs(startedAt), ack: false, note: "exception" }));
          throw error;
        }
        emit(
          sink,
          queueMessageRecord({
            queue, orgId: envelope?.orgId, requestId: envelope?.requestId, producerTraceId: envelope?.traceId,
            traceId: activeSpanIds()?.traceId, attempts: message.attempts, durationMs: elapsedMs(startedAt), ack: outcome.ack, note: noteOf(outcome),
          }),
        );
        return outcome;
      },
    );
  };
}
