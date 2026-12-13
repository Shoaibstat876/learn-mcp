import * as z from "zod";
import type { ApprovalDecision, BrowserApproval, UserState } from "../state/user-state";
import { SAFE_ID } from "../tenant";

// Step 16: the browser side of the two-call fallback (SECURITY.md, section 6.2; issue #35).
//
// A client that can't show a confirmation form gets, from the first tool call, a summary, a sealed
// token and a link to /approve?id=<approval id>. The link holds only a random id. On that page the
// person signs in to THIS server with Better Auth (the same session cookie as the sign-in pages),
// reads what will happen, types the word and approves. The second tool call sends the token back;
// the tool goes ahead only if this recorded approval is approved, unused and matches the token
// (src/security/confirmations.ts). The model never holds anything that can approve.
//
// Who may see or decide an approval: only the signed-in user it belongs to, in a company they are
// still a member of. The approval is looked up ONLY in that user's own UserState objects
// (org:<orgId>:user:<userId>, for each company D1 says they belong to now), so another user's id,
// a removed member or a guessed id all get the same 404, and nothing reveals whether it exists.
//
// The deciding request is a POST that must come from this server's own pages: its Origin must be
// this origin, Sec-Fetch-Site (when the browser sends it) "same-origin", and its body JSON, which
// a cross-site HTML form can't send without a CORS preflight this API never answers. Better Auth's
// session cookie is SameSite=Lax, so a cross-site POST doesn't carry it either.

export const APPROVE_PAGE = "/approve";
export const APPROVALS_API = "/api/approvals/";

/** An approval id: 32 lowercase hex characters (128 random bits). */
export const APPROVAL_ID = /^[0-9a-f]{32}$/;

export function newApprovalId(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function approvalUrl(origin: string, id: string): string {
  return `${origin}${APPROVE_PAGE}?id=${id}`;
}

/** What the approval API needs, so tests can supply stand-ins for the session or the database. */
export interface ApprovalDeps {
  /** This server's origin (BETTER_AUTH_URL), the only Origin a decision may come from. */
  origin: string;
  /** The signed-in user's id from the request's Better Auth session cookie, or null. */
  sessionUserId(headers: Headers): Promise<string | null>;
  /** The companies the user is a member of now (read from D1 on every request). */
  memberOrgIds(userId: string): Promise<string[]>;
  /** The user's own object in one company. */
  stateFor(owner: { orgId: string; userId: string }): DurableObjectStub<UserState> | Pick<UserState, "approvalView" | "decideApproval">;
}

const HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...extra } });
}

const NOT_FOUND = () => json(404, { error: "not_found", message: "This approval doesn't exist, has expired, or isn't yours. Ask the AI app for a new link." });

const Decision = z.object({
  decision: z.enum(["approve", "deny"]),
  typed: z.string().max(300).default(""),
});

const MAX_BODY_BYTES = 2048;

type View = Pick<BrowserApproval, "tool" | "summary" | "word" | "exp" | "status">;

/** Finds the approval in the signed-in user's own objects, in companies they still belong to. */
async function locate(deps: ApprovalDeps, userId: string, id: string): Promise<{ orgId: string; view: View } | null> {
  for (const orgId of await deps.memberOrgIds(userId)) {
    if (!SAFE_ID.test(orgId)) continue;
    const view = await deps.stateFor({ orgId, userId }).approvalView(id);
    if (view !== null) return { orgId, view };
  }
  return null;
}

/** A decision may only come from this server's own page. */
function crossSite(request: Request, origin: string): string | null {
  const sentOrigin = request.headers.get("Origin");
  if (sentOrigin === null || sentOrigin !== new URL(origin).origin) return "This request did not come from this server's approval page.";
  const site = request.headers.get("Sec-Fetch-Site");
  if (site !== null && site !== "same-origin") return "This request did not come from this server's approval page.";
  if (!(request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/json")) return "Send the decision as JSON.";
  return null;
}

/** Answers GET and POST on /api/approvals/<id>. */
export async function handleApprovalApi(request: Request, deps: ApprovalDeps): Promise<Response> {
  const id = new URL(request.url).pathname.slice(APPROVALS_API.length);
  if (!APPROVAL_ID.test(id)) return NOT_FOUND();
  if (request.method !== "GET" && request.method !== "POST") return json(405, { error: "method_not_allowed" }, { Allow: "GET, POST" });

  // The origin checks come before anything is read, so a cross-site POST learns nothing.
  if (request.method === "POST") {
    const refused = crossSite(request, deps.origin);
    if (refused !== null) return json(403, { error: "forbidden", message: refused });
  }

  const userId = await deps.sessionUserId(request.headers);
  if (userId === null) return json(401, { error: "sign_in", message: "Sign in to this server as the user who asked for this action." });

  const found = await locate(deps, userId, id);
  if (found === null) return NOT_FOUND();

  if (request.method === "GET") {
    return json(200, { tool: found.view.tool, summary: found.view.summary, word: found.view.word, status: found.view.status, expires_at: new Date(found.view.exp).toISOString() });
  }

  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return json(413, { error: "too_large" });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json(400, { error: "bad_request", message: "Send the decision as JSON." });
  }
  const parsed = Decision.safeParse(body);
  if (!parsed.success) return json(400, { error: "bad_request", message: "Send decision 'approve' or 'deny', and the word you typed." });

  const outcome: ApprovalDecision = await deps.stateFor({ orgId: found.orgId, userId }).decideApproval(id, parsed.data.decision, parsed.data.typed);
  switch (outcome) {
    case "approved":
      return json(200, { status: "approved", message: "Approved. Go back to your AI app: it can now finish this, once." });
    case "denied":
      return json(200, { status: "denied", message: "Declined. Nothing will change." });
    case "wrong_word":
      return json(422, { error: "wrong_word", message: `That isn't the word. Type ${found.view.word} exactly to approve.` });
    case "already_decided":
      return json(409, { error: "already_decided", message: "This approval was already decided. Ask the AI app for a new link if you need one." });
    case "not_found":
      return NOT_FOUND();
  }
}
