import { env } from "cloudflare:workers";
import { type ReadOnlyDb, withReadOnlyDb } from "./client";

/** Runs read-only work against this step's Neon branch (DATABASE_URL, a Wrangler secret). */
export function readSales<T>(work: (db: ReadOnlyDb) => Promise<T>): Promise<T> {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is not set. Put it in .dev.vars locally, or set the Wrangler secret.");
  return withReadOnlyDb(env.DATABASE_URL, work);
}

/**
 * The tool result when the database cannot answer. It is recoverable (try again) and says
 * nothing about the host, the SQL or the error text, which could leak details.
 */
export function databaseUnavailable(error: unknown) {
  console.error("sales query failed", { code: (error as { code?: string }).code ?? (error as Error).name });
  return {
    content: [{ type: "text" as const, text: "The sales database could not answer just now. Try the same request again in a moment." }],
    isError: true,
  };
}
