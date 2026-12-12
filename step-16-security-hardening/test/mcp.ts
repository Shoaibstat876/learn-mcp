import { exports } from "cloudflare:workers";
import { connectNewUser, registerClient, type SignedInUser } from "./auth-helpers";

// A tiny MCP client for the tests. It sends real JSON-RPC requests over HTTP
// to the Worker's own /mcp endpoint, shaped as the 2026-07-28 spec requires:
// no initialize handshake, so every request carries its version, client info
// and capabilities in _meta, plus the matching request headers.
//
// Since step 04 /mcp needs an access token. By default each test file signs in one synthetic
// user through the real OAuth flow and uses their token; useToken() switches to another user.
const PROTOCOL_VERSION = "2026-07-28";

let defaultUserPromise: Promise<SignedInUser> | undefined;
let activeToken: string | null | undefined;

/** The synthetic user this test file acts as unless useToken() says otherwise. */
export function defaultUser(): Promise<SignedInUser> {
  defaultUserPromise ??= registerClient().then((clientId) => connectNewUser(clientId));
  return defaultUserPromise;
}

/** Act as the user with this token; undefined goes back to the default user, null sends no token. */
export function useToken(token: string | null | undefined): void {
  activeToken = token;
}

async function authorizationHeader(): Promise<string | undefined> {
  if (activeToken === null) return undefined;
  return `Bearer ${activeToken ?? (await defaultUser()).accessToken}`;
}

export interface ToolResult {
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface JsonRpcResponse<T> {
  jsonrpc: "2.0";
  id: number;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpResponse<T> {
  /** The id this request was sent with, to check the response belongs to it. */
  id: number;
  status: number;
  body: JsonRpcResponse<T>;
}

let nextId = 1;

export async function mcpRequest<T>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<McpResponse<T>> {
  const id = nextId++;
  const response = await post(id, method, params);
  return { id, status: response.status, body: await readJsonRpc<T>(response) };
}

/** Sends one request and returns the raw HTTP response (for status and header checks). */
export function mcpRaw(method: string, params: Record<string, unknown> = {}): Promise<Response> {
  return post(nextId++, method, params);
}

/** Step 14: what a request declares about itself beyond the defaults. */
export interface RequestOptions {
  /** Declare the MCP Tasks extension in the request's client capabilities. */
  tasks?: boolean;
  /** Step 15: declare the MCP Events extension. */
  events?: boolean;
  /** Step 16: declare form elicitation, so the server may ask for a typed confirmation. */
  form?: boolean;
}

const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** Step 15: a request from a client that declares MCP Events (events/list, events/poll). */
export function eventRequest<T>(method: string, params: Record<string, unknown>, options: RequestOptions = { events: true }): Promise<McpResponse<T>> {
  return taskRequest<T>(method, params, options);
}

/** Step 14: a request from a client that declares MCP Tasks (or, with tasks: false, one that does not). */
export async function taskRequest<T>(method: string, params: Record<string, unknown>, options: RequestOptions = { tasks: true }): Promise<McpResponse<T>> {
  const id = nextId++;
  const response = await post(id, method, params, undefined, options);
  return { id, status: response.status, body: await readJsonRpc<T>(response) };
}

async function post(id: number, method: string, params: Record<string, unknown>, signal?: AbortSignal, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  // A real request always has a Host header, and the MCP handler checks it on localhost URLs.
  headers.Host = "localhost";
  const authorization = await authorizationHeader();
  if (authorization !== undefined) headers.Authorization = authorization;
  // tools/call and prompts/get name their target in a header too, and resources/read its URI,
  // so gateways can route without reading the body.
  // Step 14: tasks/get, tasks/update and tasks/cancel name their task.
  if (typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  } else if (typeof params.taskId === "string") {
    headers["Mcp-Name"] = params.taskId;
  } else if (typeof params.uri === "string") {
    headers["Mcp-Name"] = params.uri;
  }

  return exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-16-tests", version: "0.1.0" },
          "io.modelcontextprotocol/clientCapabilities": {
            ...(options.form === true ? { elicitation: { form: {} } } : {}),
            ...(options.tasks === true || options.events === true
              ? { extensions: { ...(options.tasks === true ? { [TASKS_EXTENSION]: {} } : {}), ...(options.events === true ? { [EVENTS_EXTENSION]: {} } : {}) } }
              : {}),
          },
        },
      },
    }),
  });
}

export interface StreamMessage {
  method?: string;
  params?: Record<string, unknown>;
}

export interface ListenStream {
  /** Resolves with the next notification method on the stream, or null after timeoutMs. */
  next(timeoutMs?: number): Promise<string | null>;
  /** Like next(), but resolves with the whole message (method and params). */
  nextMessage(timeoutMs?: number): Promise<StreamMessage | null>;
  close(): void;
}

/** Opens a subscriptions/listen stream, the way a client waits for list-changed notices. */
export async function openListenStream(notifications: Record<string, unknown>): Promise<ListenStream> {
  const controller = new AbortController();
  const response = await post(nextId++, "subscriptions/listen", { notifications }, controller.signal);
  if (response.body === null) {
    throw new Error(`subscriptions/listen returned no stream (status ${response.status})`);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const pending: StreamMessage[] = [];
  let reading: Promise<ReadableStreamReadResult<string>> | undefined;

  async function nextMessage(timeoutMs = 3000): Promise<StreamMessage | null> {
      const deadline = Date.now() + timeoutMs;
      while (pending.length === 0) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return null;
        reading ??= reader.read();
        const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), remaining));
        const result = await Promise.race([reading, timeout]);
        if (result === "timeout") return null;
        reading = undefined;
        if (result.done) return null;
        buffer += result.value;
        // SSE frames end with a blank line; each data line is one JSON-RPC message.
        let end: number;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          for (const line of frame.split("\n")) {
            if (line.startsWith("data:")) {
              const message = JSON.parse(line.slice(5).trim()) as StreamMessage;
              if (message.method !== undefined) pending.push(message);
            }
          }
        }
      }
      return pending.shift() ?? null;
  }

  return {
    nextMessage,
    async next(timeoutMs = 3000) {
      return (await nextMessage(timeoutMs))?.method ?? null;
    },
    close() {
      controller.abort();
    },
  };
}

export function callTool(name: string, args: Record<string, unknown>): Promise<McpResponse<ToolResult>> {
  return mcpRequest<ToolResult>("tools/call", { name, arguments: args });
}

// ---- Step 16: confirmations (SECURITY.md, section 6) -------------------------------------------

/** A tool result, or the server's question (input_required) with its sealed state. */
export interface ConfirmableResult extends ToolResult {
  resultType?: string;
  requestState?: string;
  inputRequests?: Record<string, { method?: string; params?: { message?: string } }>;
}

/** What the person did in the confirmation form. */
export type FormAnswer = { action: "accept"; typed: string } | { action: "decline" | "cancel" };

/** One tools/call from a client that can show confirmation forms, optionally answering an earlier question. */
export async function callToolWithForm(
  name: string,
  args: Record<string, unknown>,
  answer?: { requestState: string; form: FormAnswer },
): Promise<McpResponse<ConfirmableResult>> {
  const params: Record<string, unknown> = { name, arguments: args };
  if (answer !== undefined) {
    params.requestState = answer.requestState;
    params.inputResponses = {
      confirm: answer.form.action === "accept" ? { action: "accept", content: { confirm_text: answer.form.typed } } : { action: answer.form.action },
    };
  }
  const id = nextId++;
  const response = await post(id, "tools/call", params, undefined, { form: true });
  return { id, status: response.status, body: await readJsonRpc<ConfirmableResult>(response) };
}

/**
 * Calls a tool as a person who confirms it by typing `word` (two requests: the question, then the
 * answer with the sealed state). If the tool answers without asking (a refusal before the
 * question, or nothing to confirm), that first answer is returned. `asked` says which it was.
 */
export async function confirmTool(name: string, args: Record<string, unknown>, word: string): Promise<McpResponse<ToolResult> & { asked: boolean }> {
  const first = await callToolWithForm(name, args);
  const state = first.body.result?.requestState;
  if (first.body.result?.resultType !== "input_required" || state === undefined) return { ...first, asked: false };
  return { ...(await callToolWithForm(name, args, { requestState: state, form: { action: "accept", typed: word } })), asked: true };
}

// The server may answer with plain JSON or with a short SSE stream; clients must accept both.
async function readJsonRpc<T>(response: Response): Promise<JsonRpcResponse<T>> {
  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const events = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter((data) => data.length > 0);
    const last = events.at(-1);
    if (last === undefined) {
      throw new Error(`SSE response had no data lines: ${text}`);
    }
    return JSON.parse(last) as JsonRpcResponse<T>;
  }
  return JSON.parse(text) as JsonRpcResponse<T>;
}
