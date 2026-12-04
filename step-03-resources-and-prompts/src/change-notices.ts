import type { ServerNotifier } from "@modelcontextprotocol/server";

// The handler's notifier, set once at startup in index.ts. It is a reference to the handler,
// not request data, so keeping it at module level does not break statelessness.
//
// The SDK's notifier is in-memory: a notice only reaches clients holding a
// subscriptions/listen stream open on this same Worker copy (isolate). Cloudflare runs many
// copies, so a client listening on another copy never sees it. Reliable delivery to every
// listener needs a shared coordinator such as a Durable Object (step 11). For this step a
// missed notice is harmless: clients refresh their list when they next ask.
let notifier: ServerNotifier | undefined;

/** Sets the notifier and returns the previous one (tests use this to restore it). */
export function setNotifier(value: ServerNotifier | undefined): ServerNotifier | undefined {
  const previous = notifier;
  notifier = value;
  return previous;
}

/** Tell listening clients that the list of note:// resources changed. */
export function notesListChanged(): void {
  notifier?.resourcesChanged();
}
