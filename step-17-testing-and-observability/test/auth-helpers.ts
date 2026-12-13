import { exports } from "cloudflare:workers";

// Drives the real OAuth flow against the Worker, the way a browser and an AI app would,
// with synthetic test users only. Everything runs on the local test database.

export const ORIGIN = "http://localhost";
export const RESOURCE = `${ORIGIN}/mcp`;
export const REDIRECT_URI = "https://app.example.test/callback";

/** A minimal cookie jar: keeps the latest value of each cookie the Worker sets. */
export class Browser {
  private cookies = new Map<string, string>();

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) {
      headers.set("Cookie", [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    }
    if (init.method === "POST") headers.set("Origin", ORIGIN);
    const response = await exports.default.fetch(new URL(path, ORIGIN).href, { ...init, headers, redirect: "manual" });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const index = pair.indexOf("=");
      this.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
    return response;
  }

  /** POSTs JSON to a Better Auth endpoint and returns the parsed body (throws on an error status). */
  async postJson<T>(path: string, body: unknown): Promise<T> {
    const response = await this.fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${path} -> ${response.status}: ${text}`);
    return JSON.parse(text) as T;
  }

  async getJson<T>(path: string): Promise<T> {
    const response = await this.fetch(path, { headers: { Accept: "application/json" } });
    const text = await response.text();
    if (!response.ok) throw new Error(`${path} -> ${response.status}: ${text}`);
    return JSON.parse(text) as T;
  }
}

/** The signed part of a page URL's query, as the sign-in pages send it back (see src/auth/pages.ts). */
export function signedQuery(pageUrl: string): string {
  const params = new URL(pageUrl, ORIGIN).searchParams;
  const names = params.getAll("ba_param");
  const signed = new URLSearchParams();
  for (const [key, value] of params) {
    if (key === "sig" || key === "ba_param" || names.includes(key)) signed.append(key, value);
  }
  return signed.toString();
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge: base64Url(digest) };
}

export function decodeJwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(part.padEnd(part.length + ((4 - (part.length % 4)) % 4), "="))) as Record<string, unknown>;
}

/**
 * Step 07: connects AGAIN as an already signed-in user (same browser session), choosing `orgId` on
 * the select-company page. This is the only way to work in another company: a new connection.
 */
export async function reconnect(user: SignedInUser, clientId: string, orgId: string): Promise<SignedInUser> {
  const { verifier, challenge } = await pkcePair();
  const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    // Step 16: ask for every Stockroom scope, as a client following the 401 challenge would; consent
    // grants only those the role allows (a member gets read and write, an admin all three).
    scope: "openid profile email offline_access stockroom:read stockroom:write stockroom:admin",
    state: "state-456",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  }).toString();
  const start = await user.browser.fetch(authorize.pathname + authorize.search);
  const picker = start.headers.get("location");
  if (start.status !== 302 || picker === null || !picker.includes("/select-company")) {
    throw new Error(`a signed-in user was not sent to the company picker: ${start.status} ${picker ?? ""}`);
  }
  await user.browser.postJson("/api/auth/organization/set-active", { organizationId: orgId });
  const afterChoice = await user.browser.postJson<{ url: string }>("/api/auth/oauth2/continue", { postLogin: true, oauth_query: signedQuery(picker) });
  // Consent is remembered per user and client, so a reconnect may skip it and return the code at once.
  // The company is still the one picked above: the picker step is never skipped.
  let finalUrl = afterChoice.url;
  if (finalUrl.includes("/consent")) {
    finalUrl = (await user.browser.postJson<{ url: string }>("/api/auth/oauth2/consent", { accept: true, oauth_query: signedQuery(finalUrl) })).url;
  } else if (!finalUrl.startsWith(REDIRECT_URI)) {
    throw new Error(`expected consent or the redirect URI, got ${new URL(finalUrl).pathname}`);
  }
  const code = new URL(finalUrl).searchParams.get("code");
  if (code === null) throw new Error(`expected a code at the redirect URI, got ${new URL(finalUrl).pathname}`);
  const tokenResponse = await user.browser.fetch("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: RESOURCE }).toString(),
  });
  const tokens = (await tokenResponse.json()) as { access_token?: string; refresh_token?: string };
  if (!tokenResponse.ok || tokens.access_token === undefined) throw new Error(`token exchange failed: ${tokenResponse.status}`);
  return { browser: user.browser, userId: user.userId, orgId, accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
}

/** Registers a public test client through Dynamic Client Registration. */
export async function registerClient(browser = new Browser()): Promise<string> {
  const client = await browser.postJson<{ client_id: string }>("/api/auth/oauth2/register", {
    client_name: "Test MCP client",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  return client.client_id;
}

export interface SignedInUser {
  browser: Browser;
  userId: string;
  orgId: string;
  accessToken: string;
  refreshToken?: string;
}

let userCounter = 0;

/**
 * Runs the whole connection flow for a new synthetic user: authorize, sign up, choose the
 * company (the first one listed, or `chooseOrgId`), consent and exchange the code for tokens.
 */
export async function connectNewUser(
  clientId: string,
  options: {
    /** Which company to choose on the select-company page (default: the first listed). */
    chooseOrgId?: string;
    /** Runs after sign-up and before the company is chosen, with the new user's id. */
    afterSignUp?: (userId: string) => Promise<void>;
    /** The scope the app asks for (default: every Stockroom scope); null sends no scope parameter. */
    scope?: string | null;
  } = {},
): Promise<SignedInUser> {
  const browser = new Browser();
  userCounter += 1;
  const email = `test-user-${Date.now()}-${userCounter}@example.test`;
  const { verifier, challenge } = await pkcePair();

  const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    // Step 16: ask for every Stockroom scope, as a client following the 401 challenge would; consent
    // grants only those the role allows (a member gets read and write, an admin all three).
    scope: options.scope ?? "openid profile email offline_access stockroom:read stockroom:write stockroom:admin",
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  }).toString();
  if (options.scope === null) {
    // A client that names no scope at all (SECURITY.md 4.3: it must get read only).
    const query = new URLSearchParams(authorize.search);
    query.delete("scope");
    authorize.search = query.toString();
  }
  const start = await browser.fetch(authorize.pathname + authorize.search);
  const signInPage = start.headers.get("location");
  if (start.status !== 302 || signInPage === null || !signInPage.includes("/sign-in")) {
    throw new Error(`authorize did not send us to sign-in: ${start.status} ${await start.text()}`);
  }

  const afterSignUp = await browser.postJson<{ url: string }>("/api/auth/sign-up/email", {
    name: `Test User ${userCounter}`,
    email,
    password: "correct-horse-battery-staple",
    oauth_query: signedQuery(signInPage),
  });
  if (!afterSignUp.url.includes("/select-company")) throw new Error(`expected select-company, got ${afterSignUp.url}`);

  if (options.afterSignUp !== undefined) {
    const session = await browser.getJson<{ user: { id: string } }>("/api/auth/get-session");
    await options.afterSignUp(session.user.id);
  }

  const companies = await browser.getJson<{ id: string }[]>("/api/auth/organization/list");
  const orgId = options.chooseOrgId ?? companies[0].id;
  await browser.postJson("/api/auth/organization/set-active", { organizationId: orgId });
  const afterChoice = await browser.postJson<{ url: string }>("/api/auth/oauth2/continue", {
    postLogin: true,
    oauth_query: signedQuery(afterSignUp.url),
  });
  if (!afterChoice.url.includes("/consent")) throw new Error(`expected consent, got ${afterChoice.url}`);

  const afterConsent = await browser.postJson<{ url: string }>("/api/auth/oauth2/consent", {
    accept: true,
    oauth_query: signedQuery(afterChoice.url),
  });
  const callback = new URL(afterConsent.url);
  const code = callback.searchParams.get("code");
  if (callback.origin + callback.pathname !== REDIRECT_URI || code === null) {
    throw new Error(`expected a code at the redirect URI, got ${afterConsent.url}`);
  }

  const tokenResponse = await browser.fetch("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    }).toString(),
  });
  const tokens = (await tokenResponse.json()) as { access_token?: string; refresh_token?: string };
  if (!tokenResponse.ok || tokens.access_token === undefined) {
    throw new Error(`token exchange failed: ${tokenResponse.status} ${JSON.stringify(tokens)}`);
  }
  const claims = decodeJwtPayload(tokens.access_token);
  return {
    browser,
    userId: String(claims.sub),
    orgId,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
  };
}
