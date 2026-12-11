import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CimdFetchRefused, checkCimdUrl, fetchWithLimits } from "../src/auth/cimd-fetch";
import { createAuth } from "../src/auth/config";
import { d1Memberships } from "../src/auth/memberships";
import { Browser, ORIGIN, REDIRECT_URI, RESOURCE, connectNewUser, pkcePair, registerClient } from "./auth-helpers";

// Phase F security checks: the CIMD transport (SSRF), routes that must stay closed, and
// rate limiting. Nothing here reaches the network: fetch is replaced with a stub.

afterEach(() => {
  vi.unstubAllGlobals();
});

const LIMITS = { timeoutMs: 200, maxBytes: 1024 };
const GOOD_URL = "https://chatgpt.com/oauth/client.json";

/** Replaces the global fetch with one that answers `response` and records each call. */
function stubFetch(answer: () => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: input instanceof Request ? input.url : String(input), init });
    return answer();
  });
  return calls;
}

const json = (body: string, headers: Record<string, string> = {}, status = 200) =>
  new Response(body, { status, headers: { "Content-Type": "application/json", ...headers } });

describe("CIMD URL rules (checked before any network request)", () => {
  it.each([
    ["plain http", "http://chatgpt.com/oauth/client.json"],
    ["a look-alike host", "https://evilchatgpt.com/oauth/client.json"],
    ["an allowlisted name as a subdomain of another host", "https://chatgpt.com.evil.test/client.json"],
    ["a subdomain of an allowlisted host (no suffix matching)", "https://x.chatgpt.com/client.json"],
    ["a trailing dot", "https://chatgpt.com./oauth/client.json"],
    ["credentials", "https://user:pass@chatgpt.com/oauth/client.json"],
    ["an allowlisted name as the username", "https://chatgpt.com@evil.test/client.json"],
    ["a non-default port", "https://chatgpt.com:8443/oauth/client.json"],
    ["loopback IPv4", "https://127.0.0.1/client.json"],
    ["decimal IPv4", "https://2130706433/client.json"],
    ["hex IPv4", "https://0x7f000001/client.json"],
    ["octal IPv4", "https://0177.0.0.1/client.json"],
    ["loopback IPv6", "https://[::1]/client.json"],
    ["IPv4-mapped IPv6", "https://[::ffff:127.0.0.1]/client.json"],
    ["link-local (cloud metadata)", "https://169.254.169.254/latest/meta-data"],
    ["private 10/8", "https://10.0.0.1/client.json"],
    ["private 192.168/16", "https://192.168.1.1/client.json"],
    ["localhost", "https://localhost/client.json"],
    ["not a URL", "chatgpt.com/oauth/client.json"],
  ])("refuses %s", async (_label, url) => {
    expect(() => checkCimdUrl(url)).toThrow(CimdFetchRefused);
    const calls = stubFetch(() => json("{}"));
    await expect(fetchWithLimits(url, undefined, LIMITS)).rejects.toThrow(CimdFetchRefused);
    expect(calls).toHaveLength(0);
  });

  it("accepts the exact allowlisted hosts, and an upper-case host after the URL parser lowers it", () => {
    expect(checkCimdUrl(GOOD_URL).hostname).toBe("chatgpt.com");
    expect(checkCimdUrl("https://claude.ai/oauth/claude-code-client-metadata").hostname).toBe("claude.ai");
    expect(checkCimdUrl("https://ChatGPT.COM/oauth/client.json").hostname).toBe("chatgpt.com");
    // :443 is the https default, so the parser drops it: the same destination, not another port.
    expect(checkCimdUrl("https://chatgpt.com:443/oauth/client.json").href).toBe(GOOD_URL);
  });

  it("refuses methods other than GET and HEAD", async () => {
    const calls = stubFetch(() => json("{}"));
    await expect(fetchWithLimits(GOOD_URL, { method: "POST" }, LIMITS)).rejects.toThrow(/method POST/);
    expect(calls).toHaveLength(0);
  });
});

describe("CIMD responses", () => {
  it("fetches an allowed document without following redirects", async () => {
    const calls = stubFetch(() => json('{"client_id":"https://chatgpt.com/oauth/client.json"}'));
    const response = await fetchWithLimits(GOOD_URL, undefined, LIMITS);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ client_id: GOOD_URL });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.redirect).toBe("manual");
  });

  it.each([301, 302, 303, 307, 308])("refuses a %i redirect", async (status) => {
    stubFetch(() => new Response(null, { status, headers: { Location: "http://169.254.169.254/" } }));
    await expect(fetchWithLimits(GOOD_URL, undefined, LIMITS)).rejects.toThrow(/redirect/);
  });

  it("passes 304 Not Modified through, so a cached document can be revalidated", async () => {
    stubFetch(() => new Response(null, { status: 304 }));
    expect((await fetchWithLimits(GOOD_URL, undefined, LIMITS)).status).toBe(304);
  });

  it("returns other error statuses as they are, for Better Auth to report", async () => {
    stubFetch(() => new Response("missing", { status: 404 }));
    expect((await fetchWithLimits(GOOD_URL, undefined, LIMITS)).status).toBe(404);
  });

  it("gives up after the timeout", async () => {
    // A server that never answers; the stub gives up only when the fetcher's signal aborts.
    vi.stubGlobal("fetch", (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
    );
    await expect(fetchWithLimits(GOOD_URL, undefined, LIMITS)).rejects.toThrow(/timed out/);
  });

  it("refuses a body that declares it is over the size cap", async () => {
    stubFetch(() => json("{}", { "Content-Length": String(LIMITS.maxBytes + 1) }));
    await expect(fetchWithLimits(GOOD_URL, undefined, LIMITS)).rejects.toThrow(/too large/);
  });

  it("refuses a streamed body over the size cap even with no Content-Length", async () => {
    const big = new TextEncoder().encode(`"${"x".repeat(LIMITS.maxBytes)}"`);
    stubFetch(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(big);
          controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "application/json" } });
    });
    await expect(fetchWithLimits(GOOD_URL, undefined, LIMITS)).rejects.toThrow(/too large/);
  });

  it("refuses a content type other than JSON", async () => {
    stubFetch(() => new Response("<html></html>", { headers: { "Content-Type": "text/html" } }));
    await expect(fetchWithLimits(GOOD_URL, undefined, LIMITS)).rejects.toThrow(/content type/);
  });

  it("accepts JSON with a charset parameter", async () => {
    stubFetch(() => new Response("{}", { headers: { "Content-Type": "application/json; charset=utf-8" } }));
    expect((await fetchWithLimits(GOOD_URL, undefined, LIMITS)).status).toBe(200);
  });
});

describe("the OAuth server never fetches a client_id URL that is not allowlisted", () => {
  it("refuses to start sign-in for a metadata-document client on another host", async () => {
    const calls = stubFetch(() => json("{}"));
    const { challenge } = await pkcePair();
    const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: "https://169.254.169.254/client.json",
      redirect_uri: REDIRECT_URI,
      scope: "openid",
      state: "s",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: RESOURCE,
    }).toString();
    const response = await new Browser().fetch(authorize.pathname + authorize.search);
    expect(response.headers.get("location") ?? "").not.toContain("/sign-in");
    expect(calls).toHaveLength(0);
  });
});

describe("routes that stay closed", () => {
  it.each([
    ["POST", "/api/auth/oauth2/create-client", { redirect_uris: ["https://evil.example.test/cb"], skip_consent: true }],
    ["POST", "/api/auth/oauth2/update-client", { client_id: "x", update: { skip_consent: true } }],
    ["POST", "/api/auth/oauth2/delete-client", { client_id: "x" }],
    ["POST", "/api/auth/oauth2/client/rotate-secret", { client_id: "x" }],
    ["GET", "/api/auth/oauth2/get-clients", undefined],
    ["GET", "/api/auth/oauth2/get-client?client_id=x", undefined],
    ["POST", "/api/auth/admin/oauth2/create-client", { redirect_uris: ["https://evil.example.test/cb"], skip_consent: true }],
    ["POST", "/api/auth/token", undefined],
  ])("%s %s is not available, even to a signed-in user", async (method, path, body) => {
    const clientId = await registerClient();
    const { browser } = await connectNewUser(clientId);
    const response = await browser.fetch(path, {
      method,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(404);
  });

  it("Dynamic Client Registration refuses skip_consent", async () => {
    const response = await new Browser().fetch("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
        skip_consent: true,
      }),
    });
    expect(response.ok).toBe(false);
  });
});

describe("rate limiting", () => {
  it("stops repeated sign-in attempts from one address", async () => {
    // Its own instance with rate limiting on (the shared test instance has it off), on the test D1.
    const limited = createAuth({
      database: env.DB,
      baseURL: ORIGIN,
      secret: env.BETTER_AUTH_SECRET,
      memberships: d1Memberships(env.DB),
      fetchClientMetadataResource: () => Promise.reject(new Error("not used")),
      rateLimit: true,
    });
    const address = `203.0.113.${Math.floor(Math.random() * 250) + 1}`;
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await limited.handler(
        new Request(`${ORIGIN}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: ORIGIN, "cf-connecting-ip": address },
          body: JSON.stringify({ email: "nobody@example.test", password: "wrong-password-123" }),
        }),
      );
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 3).every((status) => status !== 429)).toBe(true);
    expect(statuses[3]).toBe(429);
  });
});
