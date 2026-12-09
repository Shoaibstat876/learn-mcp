// The network transport Better Auth's CIMD plugin uses to download a Client ID Metadata
// Document (the JSON an AI app publishes at the URL it uses as its client_id), and any
// resource that document points to, such as a jwks_uri.
//
// Why a strict allowlist: Better Auth's contract for this transport is "resolve the hostname
// once, reject special-use addresses (RFC 6890), connect to that exact address, refuse
// redirects". Workers' fetch() cannot pin a connection to a resolved address, so a DNS check
// followed by fetch() could be bypassed by DNS rebinding. Instead we only ever fetch from a
// short list of exact, public client hostnames we trust. Everything else is refused before any
// network request is made; apps not on the list can still connect through Dynamic Client
// Registration, which makes the server fetch nothing.

/** Exact hostnames whose metadata documents we fetch. No wildcards, no suffix matching. */
export const TRUSTED_CIMD_HOSTS: ReadonlySet<string> = new Set([
  "chatgpt.com", // ChatGPT: https://chatgpt.com/oauth/client.json
  "claude.ai", // Claude (claude.ai, Desktop) and Claude Code
]);

export const CIMD_TIMEOUT_MS = 5_000;
export const CIMD_MAX_BYTES = 64 * 1024;

/** Thrown for every refused fetch. The message is safe to log: it holds no tokens. */
export class CimdFetchRefused extends Error {
  constructor(reason: string) {
    super(`CIMD fetch refused: ${reason}`);
    this.name = "CimdFetchRefused";
  }
}

const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Checks a URL against the allowlist rules without fetching it.
 * Returns the parsed URL when it is allowed, otherwise throws CimdFetchRefused.
 */
export function checkCimdUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CimdFetchRefused("not an absolute URL");
  }
  if (url.protocol !== "https:") throw new CimdFetchRefused("only https is allowed");
  if (url.username !== "" || url.password !== "") throw new CimdFetchRefused("credentials in the URL are not allowed");
  // The URL parser turns decimal, octal and hex IPv4 forms into dotted form and keeps IPv6 in brackets.
  if (url.hostname.startsWith("[") || IPV4_LITERAL.test(url.hostname)) {
    throw new CimdFetchRefused("IP address hosts are not allowed");
  }
  if (url.port !== "") throw new CimdFetchRefused("explicit ports are not allowed");
  if (!TRUSTED_CIMD_HOSTS.has(url.hostname)) {
    throw new CimdFetchRefused(`host ${url.hostname} is not on the allowlist`);
  }
  return url;
}

export interface CimdLimits {
  timeoutMs: number;
  maxBytes: number;
}

/** The transport the server uses, with the production limits. */
export function fetchClientMetadataResource(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetchWithLimits(input, init, { timeoutMs: CIMD_TIMEOUT_MS, maxBytes: CIMD_MAX_BYTES });
}

/**
 * Same shape as fetch(). Only GET and HEAD, only allowlisted hosts, no redirects
 * (except 304 Not Modified, which Better Auth uses to revalidate a cached document),
 * a timeout, a JSON-only content type and a size cap on the body.
 * The limits are a parameter only so tests can use small ones.
 */
export async function fetchWithLimits(input: RequestInfo | URL, init: RequestInit | undefined, limits: CimdLimits): Promise<Response> {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const url = checkCimdUrl(raw);

  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method !== "GET" && method !== "HEAD") throw new CimdFetchRefused(`method ${method} is not allowed`);

  const timeout = AbortSignal.timeout(limits.timeoutMs);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;

  let response: Response;
  try {
    response = await fetch(url.href, {
      method,
      headers: init?.headers ?? (input instanceof Request ? input.headers : undefined),
      redirect: "manual",
      signal,
    });
  } catch (error) {
    if (timeout.aborted) throw new CimdFetchRefused("timed out");
    throw error;
  }

  if (response.status === 304) return response;
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new CimdFetchRefused(`redirect (${response.status}) is not followed`);
  }
  if (!response.ok) return response; // Better Auth reports a non-2xx answer as a failed lookup.

  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (contentType !== "application/json") {
    await response.body?.cancel();
    throw new CimdFetchRefused(`content type ${contentType || "(none)"} is not application/json`);
  }

  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (declaredLength > limits.maxBytes) {
    await response.body?.cancel();
    throw new CimdFetchRefused("document is too large");
  }
  if (method === "HEAD" || response.body === null) return response;

  // Read at most limits.maxBytes, even if Content-Length was missing or wrong.
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limits.maxBytes) {
      await reader.cancel();
      throw new CimdFetchRefused("document is too large");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
