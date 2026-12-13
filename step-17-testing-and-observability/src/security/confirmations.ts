import { env } from "cloudflare:workers";
import {
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import { userStateFor, type ApprovalUse } from "../state/user-state";
import type { Tenant } from "../tenant";
import { approvalUrl, newApprovalId } from "./approvals";

// Step 16: sealed confirmations for the destructive and irreversible tools (SECURITY.md, section 6):
// remove_member, clear_draft, approve_report, bulk_import_orders (once, before anything is queued),
// add_policy_document when it replaces a document, update_company_playbook when it overwrites one.
//
// The first call changes nothing. It answers with a confirmation sealed by HMAC-SHA256
// (createRequestStateCodec, key REQUEST_STATE_HMAC_KEY, five-minute expiry) that is bound to the
// company, the user, the tool and a hash of the validated arguments, and carries a one-time nonce.
//
//   Client with form elicitation (2026-07-28): an input_required result. The client asks the user
//     with a form and retries the same call with the answer and the sealed requestState. The SDK
//     verifies the seal and expiry BEFORE the tool runs (ServerOptions.requestState.verify in
//     src/server.ts) and refuses a tampered or expired one with -32602.
//   Any other client, for a tool that opts in (browserApproval: all six tools above): the two-call
//     fallback with a browser approval (issue #35, SECURITY.md section 6.2). The first call returns
//     a summary, a sealed token and a link; the person approves on this server's own page, signed
//     in with Better Auth (src/security/approvals.ts); the second call sends the token back as
//     `confirmation` and goes ahead only if that recorded approval is approved, unused and matches.
//     The token alone approves nothing, so a steered model sending it straight back changes nothing.
//   Any other client, for a tool that does not opt in: REFUSED, with no challenge (SECURITY.md, section 6.1).
//   The tool runs its own checks (the caller's current role, the target as it is now) on EVERY call,
//   the second one included, before it asks or checks; `bound` ties the approval to that target.
//
// On the way back the tool goes ahead only if the client still declares form elicitation, it sent
// an elicitation answer "accept, yes", the seal is valid and unexpired, the company, user, tool and
// arguments all match THIS call, and the nonce was never used before (counted in the user's own
// UserState object). A sealed challenge alone never authorizes anything.
//
// The seal is signed, not encrypted: the client can read the payload. It holds ids and a hash,
// never a secret or the arguments themselves.

export const CONFIRMATION_TTL_SECONDS = 300;

/** What a confirmation is bound to. */
export interface ConfirmationPayload {
  v: 1;
  org: string;
  user: string;
  tool: string;
  /** SHA-256 (hex) of the canonical validated arguments, without `confirmation`. */
  args: string;
  /** One-time id; the user's UserState refuses it the second time. */
  nonce: string;
  /** When it expires (ms), so the nonce is kept exactly as long as the seal is valid. */
  exp: number;
  /** Step 16 (issue #35): set only on a browser-approval token: the approval it waits for. */
  approval?: string;
}

/** The form the client shows: one yes/no question. */
// The form the client shows: one text field where the person types the word the tool names (the
// target's ID where it has a short one, as GitHub asks for a repository's name before deleting it).
// README step 4: "asks the user to type the order number, or the word the tool names, to confirm".
const FORM_KEY = "confirm";
const MAX_TYPED = 300;

function confirmForm(word: string) {
  return z.object({ confirm_text: z.string().max(MAX_TYPED).describe(`Type ${word} to confirm`) });
}

/** Typed text matches when it is the word, ignoring case and spaces around it. */
export function typedMatches(typed: string, word: string): boolean {
  return typed.trim().toLowerCase() === word.trim().toLowerCase();
}

// ---- The codec ----------------------------------------------------------------------------------

const codecs = new Map<string, RequestStateCodec<ConfirmationPayload>>();

/** The codec for a key, or null when the key is missing or shorter than 32 bytes (fail closed). */
export function codecFor(key: string | undefined): RequestStateCodec<ConfirmationPayload> | null {
  if (typeof key !== "string" || new TextEncoder().encode(key).length < 32) return null;
  let codec = codecs.get(key);
  if (codec === undefined) {
    codec = createRequestStateCodec<ConfirmationPayload>({ key, ttlSeconds: CONFIRMATION_TTL_SECONDS });
    codecs.set(key, codec);
  }
  return codec;
}

/** The codec for this Worker's REQUEST_STATE_HMAC_KEY secret. */
export function confirmationCodec(): RequestStateCodec<ConfirmationPayload> | null {
  return codecFor(env.REQUEST_STATE_HMAC_KEY);
}

/** For ServerOptions.requestState.verify: the SDK refuses the round (-32602) if this throws. */
export async function verifyRequestState(state: string, ctx: ServerContext): Promise<ConfirmationPayload> {
  const codec = confirmationCodec();
  if (codec === null) throw new Error("not_configured");
  return codec.verify(state, ctx);
}

// ---- Binding to the arguments -------------------------------------------------------------------

/** JSON with object keys sorted at every level, so the same arguments always give the same text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** SHA-256 of the canonical validated arguments, leaving out the `confirmation` field itself. */
export async function argumentsHash(args: Record<string, unknown>): Promise<string> {
  const { confirmation: _ignored, ...rest } = args;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(rest)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- What the user is shown ----------------------------------------------------------------------

/**
 * A value typed by someone (a title, a customer name), as it appears in a confirmation: one line,
 * quoted, at most `max` characters. Line breaks and control characters can't add lines to the
 * question, so text inside a value can't pose as part of what the server is asking.
 */
export function shown(value: string, max = 60): string {
  const oneLine = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  const cut = oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
  return `"${cut.replace(/"/g, "'")}"`;
}

// ---- Which way to ask ---------------------------------------------------------------------------

const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

/** True when this is a 2026-07-28 request whose client declares form elicitation. */
export function canElicitForm(era: "legacy" | "modern", ctx: ServerContext): boolean {
  if (era !== "modern") return false;
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: unknown } | undefined;
  const elicitation = capabilities?.elicitation;
  if (typeof elicitation !== "object" || elicitation === null) return false;
  // An empty object means form mode (the spec's default); otherwise form must be listed.
  const modes = Object.keys(elicitation);
  return modes.length === 0 || modes.includes("form");
}

// ---- The decision -------------------------------------------------------------------------------

export type ConfirmationOutcome = { approved: true } | { approved: false; result: CallToolResult | InputRequiredResult };

/** Results that change nothing. "Not confirmed:" is a fixed prefix the audit log reads. */
function notConfirmed(why: string): { approved: false; result: CallToolResult } {
  return { approved: false, result: { content: [{ type: "text", text: `Not confirmed: ${why} Nothing was changed.` }], isError: true } };
}

export interface ConfirmRequest {
  tenant: Tenant;
  tool: string;
  /** The validated arguments, as the tool received them. */
  args: Record<string, unknown>;
  ctx: ServerContext;
  era: "legacy" | "modern";
  /** What will happen, in one or two plain sentences, shown to the user. */
  summary: string;
  /**
   * What the person must type to confirm: the target's short ID (a document ID, a member's email)
   * or a word that names the action (DISCARD, PUBLISH, IMPORT, OVERWRITE, REMOVE). Never a secret.
   */
  confirmWord: string;
  /**
   * The current state of what the action targets, when the arguments don't name it (for example
   * the draft's ref and last change). Hashed with the arguments, so if it changes after the user
   * agreed, the confirmation no longer matches and the user is asked again.
   */
  bound?: Record<string, unknown>;
  /**
   * Step 16 (issue #35): offer the browser approval to a client without a confirmation form,
   * instead of refusing it. The tool's input schema must then have an optional `confirmation`
   * string and its output schema the ApprovalPendingFields.
   */
  browserApproval?: boolean;
  /** The tool's own structured result while nothing has changed yet (e.g. { cleared: false }). */
  unchanged?: Record<string, unknown>;
}

/** The second call's argument: the sealed token from the first call, sent back unchanged. */
export const ConfirmationArgument = z
  .string()
  .max(4096)
  .optional()
  .describe("Only for the second call after a browser approval: the confirmation token the first call returned, unchanged. Leave out otherwise.");

/** Extra output fields while a browser approval is waiting. */
export const ApprovalPendingFields = {
  approval_url: z.string().optional().describe("Give this link to the user to approve in the browser."),
  confirmation: z.string().optional().describe("Send this back unchanged as confirmation, after the user has approved."),
  approval_expires_at: z.string().optional(),
};

/**
 * Asks for a confirmation, or checks the one this call carries. Returns { approved: true } only
 * when the call may go ahead; otherwise the result the tool must return as it is, having changed
 * nothing.
 */
export async function confirmOrAsk(request: ConfirmRequest): Promise<ConfirmationOutcome> {
  const { tenant, tool, args, ctx, era, summary } = request;
  const codec = confirmationCodec();
  if (codec === null) {
    console.error("confirmation refused: REQUEST_STATE_HMAC_KEY is missing or too short", { requestId: tenant.requestId, tool });
    return notConfirmed("this server can't seal confirmations right now (it is missing its confirmation key), so the action is refused.");
  }
  const argsHash = await argumentsHash(request.bound === undefined ? args : { ...args, $bound: request.bound });

  // Issue #35: the second call of the browser-approval fallback.
  if (request.browserApproval === true && typeof args.confirmation === "string") {
    return checkBrowserApproval(codec, args.confirmation, tenant, tool, argsHash, ctx);
  }

  // A client that can't show the form: the browser approval where the tool offers it, else refused.
  if (!canElicitForm(era, ctx)) {
    return request.browserApproval === true ? startBrowserApproval(codec, request, argsHash) : noApprovalFlow(tool, summary);
  }

  // A retried call: the SDK has verified the seal and expiry already. The approval itself is the
  // client's elicitation answer; the sealed state only ties that answer to this exact question.
  const state = ctx.mcpReq.requestState<ConfirmationPayload | string>();
  if (state !== undefined) {
    if (typeof state === "string") return notConfirmed("the confirmation could not be checked."); // no verify hook: never trust it
    const answer = inputResponse(ctx.mcpReq.inputResponses, FORM_KEY);
    if (answer.kind !== "elicit") return ask(codec, request, argsHash); // a challenge with no answer: ask again
    if (answer.action !== "accept") return notConfirmed("you cancelled.");
    const parsed = confirmForm(request.confirmWord).safeParse(answer.content ?? {});
    if (!parsed.success || !typedMatches(parsed.data.confirm_text, request.confirmWord)) {
      return notConfirmed(`the text typed did not match ${shown(request.confirmWord, 254)}.`);
    }
    return check(state, tenant, tool, argsHash);
  }

  // A first call: ask with the form.
  return ask(codec, request, argsHash);
}

/** The bound fields must all match this call, and the nonce must be new. */
async function check(payload: ConfirmationPayload, tenant: Tenant, tool: string, argsHash: string): Promise<ConfirmationOutcome> {
  if (payload.v !== 1 || payload.org !== tenant.orgId || payload.user !== tenant.userId) {
    return notConfirmed("that confirmation was given to someone else.");
  }
  // A browser-approval token is approved in the browser, never by a form answer.
  if (payload.approval !== undefined) return notConfirmed("that confirmation needs the user's approval in the browser.");
  if (payload.tool !== tool) return notConfirmed(`that confirmation was for ${payload.tool}, not ${tool}.`);
  if (payload.args !== argsHash) return notConfirmed("the details changed after the user confirmed. Ask the user again for these details.");
  if (!(await userStateFor(tenant).consumeConfirmation(payload.nonce, payload.exp))) {
    return notConfirmed("that confirmation was already used. Each one works once.");
  }
  return { approved: true };
}

/**
 * For a client that can't show the form: refused, with no challenge to send back, and told how to
 * approve instead. "Not confirmed:" is the audit log's refused:confirmation.
 */
function noApprovalFlow(tool: string, summary: string): { approved: false; result: CallToolResult } {
  const text =
    `Not confirmed: ${tool} changes data that can't easily be restored (${summary}), so it needs the user's approval in a ` +
    "confirmation form, and this client did not say it can show one. Nothing was changed. Tell the user: to do this, use a " +
    "chat app that supports MCP confirmation forms (form elicitation, protocol 2026-07-28) and ask again there; or ask a " +
    "company admin to do it there. Do not retry this call here: it will be refused the same way.";
  return { approved: false, result: { content: [{ type: "text", text }], isError: true } };
}

/** Seals a new confirmation and returns the form question. */
async function ask(codec: RequestStateCodec<ConfirmationPayload>, request: ConfirmRequest, argsHash: string): Promise<ConfirmationOutcome> {
  const { tenant, tool, ctx, summary, confirmWord } = request;
  const payload: ConfirmationPayload = {
    v: 1,
    org: tenant.orgId,
    user: tenant.userId,
    tool,
    args: argsHash,
    nonce: crypto.randomUUID(),
    exp: Date.now() + CONFIRMATION_TTL_SECONDS * 1000,
  };
  const sealed = await codec.mint(payload, ctx);
  return {
    approved: false,
    result: inputRequired({
      inputRequests: { [FORM_KEY]: inputRequired.elicit({ message: `${summary} To go ahead, type ${shown(confirmWord, 254)} below.`, requestedSchema: confirmForm(confirmWord) }) },
      requestState: sealed,
    }),
  };
}

// ---- Issue #35: the browser-approval fallback ----------------------------------------------------

/** "Approval needed:" is a fixed prefix the audit log reads as pending:confirmation. */
async function startBrowserApproval(codec: RequestStateCodec<ConfirmationPayload>, request: ConfirmRequest, argsHash: string): Promise<ConfirmationOutcome> {
  const { tenant, tool, summary, confirmWord } = request;
  const approvalId = newApprovalId();
  const nonce = crypto.randomUUID();
  const exp = Date.now() + CONFIRMATION_TTL_SECONDS * 1000;
  const payload: ConfirmationPayload = { v: 1, org: tenant.orgId, user: tenant.userId, tool, args: argsHash, nonce, exp, approval: approvalId };
  const sealed = await codec.mint(payload);
  const created = await userStateFor(tenant).createApproval(approvalId, { tool, args: argsHash, nonce, summary, word: confirmWord, exp });
  if (!created) return notConfirmed("too many approvals are already waiting for this user. Finish or let them expire (5 minutes), then ask again.");
  const url = approvalUrl(env.BETTER_AUTH_URL, approvalId);
  const expiresAt = new Date(exp).toISOString();
  const text =
    `Approval needed: ${summary} Nothing has changed yet. This client can't show a confirmation form, so the user must approve in the browser: ` +
    `give the user this link: ${url} . There they sign in as themselves, check what will happen, type ${shown(confirmWord, 254)} and approve. ` +
    `After they say they approved, call ${tool} again with the same arguments and confirmation set to this token: ${sealed} . ` +
    `The link and the token expire at ${expiresAt} and work once. Do not approve on the user's behalf.`;
  return {
    approved: false,
    result: {
      content: [{ type: "text", text }],
      structuredContent: { ...(request.unchanged ?? {}), approval_url: url, confirmation: sealed, approval_expires_at: expiresAt },
    },
  };
}

const APPROVAL_REFUSALS: Record<Exclude<ApprovalUse, "ok">, string> = {
  pending: "the user has not approved it in the browser yet. Ask them to open the link and approve, then call again with the same token.",
  denied: "the user declined it in the browser.",
  used: "that approval was already used. Each one works once.",
  mismatch: "that token doesn't match the approval it names.",
  not_found: "that approval doesn't exist or has expired. Ask again to get a new link.",
};

async function checkBrowserApproval(codec: RequestStateCodec<ConfirmationPayload>, token: string, tenant: Tenant, tool: string, argsHash: string, ctx: ServerContext): Promise<ConfirmationOutcome> {
  let payload: ConfirmationPayload;
  try {
    payload = await codec.verify(token, ctx);
  } catch (error) {
    const expired = error instanceof Error && error.message === "expired";
    return notConfirmed(expired ? "that confirmation has expired. Ask again to get a new link." : "that confirmation token is not valid.");
  }
  if (payload.approval === undefined) return notConfirmed("that token was not issued for a browser approval.");
  if (payload.v !== 1 || payload.org !== tenant.orgId || payload.user !== tenant.userId) {
    return notConfirmed("that confirmation was given to someone else.");
  }
  if (payload.tool !== tool) return notConfirmed(`that confirmation was for ${payload.tool}, not ${tool}.`);
  if (payload.args !== argsHash) return notConfirmed("the details changed after the user was asked. Ask the user again for these details.");
  const use = await userStateFor(tenant).consumeApproval(payload.approval, payload.nonce, tool, argsHash);
  if (use !== "ok") return notConfirmed(APPROVAL_REFUSALS[use]);
  return { approved: true };
}
