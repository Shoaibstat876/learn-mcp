import { exports } from "cloudflare:workers";

// A tiny MCP client for the tests. It sends real JSON-RPC requests over HTTP
// to the Worker's own /mcp endpoint, shaped as the 2026-07-28 spec requires:
// no initialize handshake, so every request carries its version, client info
// and capabilities in _meta, plus the matching request headers.
const PROTOCOL_VERSION = "2026-07-28";

export interface ToolResult {
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface JsonRpcResponse<T> {
  jsonrpc: "2.0";
  id: number;
  result?: T;
  error?: { code: number; message: string };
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
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  // tools/call names its tool in a header too, so gateways can route without reading the body.
  if (typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  }

  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-01-tests", version: "0.1.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  return { id, status: response.status, body: await readJsonRpc<T>(response) };
}

export function callTool(name: string, args: Record<string, unknown>): Promise<McpResponse<ToolResult>> {
  return mcpRequest<ToolResult>("tools/call", { name, arguments: args });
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
