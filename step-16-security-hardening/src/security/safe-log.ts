// Step 16: what a log line may say about an error (SECURITY.md, section 11).
//
// Never the message: a database error's message can hold SQL, a hostname, a connection string or a
// value from the data, and an exception's message can hold anything. A log line gets only a code
// from a KNOWN list, and every other value becomes "unknown". So even an error whose `code` or
// `name` was set from data can't put that data in a log.
// Every log line in src/ that mentions an error goes through this (test-node/safe-logging.test.ts).

/** Standard JavaScript and Web Platform error names. */
const ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
  "AbortError",
  "TimeoutError",
  "NetworkError",
  "DOMException",
  "DatabaseError", // pg's class for an error the server sent (its code is the SQLSTATE)
]);

/** Network and system error codes (Node.js errno names that pg and fetch report). */
const SYSTEM_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

/** This server's own error classes. Their instances keep name "Error", so the class decides. */
const OWN_CLASSES = new Set([
  "CimdFetchRefused",
  "EventsNotReady",
  "RoleLookupFailed",
  "TooManyOpenImports",
  "TooManyOpenReports",
  "DocumentError",
  "OrderProblem",
  "ReplaceNotConfirmed",
  "OverwriteNotConfirmed",
  "ServiceNotAllowed",
]);

/**
 * A Postgres SQLSTATE: five characters, in one of the classes Postgres defines (00-5x, HV, P0, XX),
 * for example 28P01 (password failed), 40001 (serialization), 42501 (insufficient privilege).
 */
const SQLSTATE = /^(?:[0-5][0-9A-Z]|HV|P0|XX)[0-9A-Z]{3}$/;

/** A JSON-RPC or MCP error code: an integer in the reserved range (-32768 to -32000). */
function rpcCode(value: unknown): string | null {
  return typeof value === "number" && Number.isInteger(value) && value >= -32768 && value <= -32000 ? String(value) : null;
}

/** True if a value is a code this server knows to be safe in a log. */
export function isKnownSafeCode(value: unknown): boolean {
  return typeof value === "string" && (ERROR_NAMES.has(value) || SYSTEM_CODES.has(value) || OWN_CLASSES.has(value) || SQLSTATE.test(value));
}

/**
 * A short code for an error, for logs: its `code` if that is a known code (a SQLSTATE, a system
 * code or a JSON-RPC code); an error with any other code is "unknown". Without a code: its own
 * class if it is one of ours, else its `name` if that is a standard error name, else "unknown".
 */
export function safeCode(error: unknown): string {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) return "unknown";
  const { code, name } = error as { code?: unknown; name?: unknown };
  if (typeof code === "string" && (SYSTEM_CODES.has(code) || SQLSTATE.test(code) || OWN_CLASSES.has(code) || ERROR_NAMES.has(code))) return code;
  const rpc = rpcCode(code);
  if (rpc !== null) return rpc;
  // An error that carries a code we don't know says nothing more: not even its name.
  if (code !== undefined && code !== null) return "unknown";
  const ownClass = (error as { constructor?: { name?: unknown } }).constructor?.name;
  if (typeof ownClass === "string" && OWN_CLASSES.has(ownClass)) return ownClass;
  if (typeof name === "string" && ERROR_NAMES.has(name)) return name;
  return "unknown";
}
