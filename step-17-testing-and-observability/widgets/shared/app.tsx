// Shared plumbing for the three widgets: connect to the host with the standard MCP Apps API
// (@modelcontextprotocol/ext-apps, nothing Claude- or ChatGPT-specific), follow the host's theme,
// and hold the latest tool input and result.
//
// Security rules every widget follows:
// - Everything from a tool result is untrusted business data. It is rendered by React as text
//   (never innerHTML / dangerouslySetInnerHTML), so a customer named "<img onerror=...>" is just text.
// - The widget never fetches anything itself (the resource declares no CSP domains, so the host
//   blocks it anyway). Data arrives only through the host: the tool result, or callServerTool,
//   which runs the server tool with the same signed-in user and company as the chat.
import { applyDocumentTheme, type App, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState, type ReactNode } from "react";

export interface ToolResultLike {
  content?: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** The text of a result, for error messages and the fallback view. */
export function resultText(result: ToolResultLike | undefined): string {
  return (result?.content ?? []).filter((c) => c.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
}

export interface WidgetState<T> {
  app: App | null;
  connected: boolean;
  connectError: Error | null;
  /** The arguments the model called the tool with (filters, for example). */
  input: Record<string, unknown> | undefined;
  /** The parsed structured result, or null when there is none yet or it did not parse. */
  data: T | null;
  /** A tool error, or a result the widget could not read: shown as text, never as HTML. */
  problem: string | null;
  setData: (data: T | null) => void;
  setProblem: (problem: string | null) => void;
}

/**
 * Connects to the host. `parse` checks the structured result's shape at run time: the widget does
 * not trust it blindly, and anything unexpected becomes a readable problem instead of a crash.
 */
export function useWidget<T>(name: string, parse: (value: unknown) => T | null): WidgetState<T> {
  const [input, setInput] = useState<Record<string, unknown> | undefined>(undefined);
  const [data, setData] = useState<T | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [context, setContext] = useState<McpUiHostContext | undefined>(undefined);

  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "0.1.0" },
    capabilities: {},
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput(params.arguments as Record<string, unknown> | undefined);
      created.ontoolresult = (result) => {
        const parsed = readResult(result as ToolResultLike, parse);
        setData(parsed.data);
        setProblem(parsed.problem);
      };
      created.ontoolcancelled = () => setProblem("The request was cancelled.");
      created.onhostcontextchanged = (changed) => {
        setContext((previous) => ({ ...previous, ...changed }));
        if (changed.theme) applyDocumentTheme(changed.theme);
      };
    },
  });

  // Host colours and fonts as CSS variables; our stylesheet falls back to its own values.
  const initial = app?.getHostContext();
  useHostStyles(app, initial);
  if (initial?.theme && context === undefined) applyDocumentTheme(initial.theme);

  return { app, connected: isConnected, connectError: error, input, data, problem, setData, setProblem };
}

/** Turns a tool result into data or a problem message. Used for callServerTool results too. */
export function readResult<T>(result: ToolResultLike, parse: (value: unknown) => T | null): { data: T | null; problem: string | null } {
  if (result.isError) return { data: null, problem: resultText(result) || "The tool reported an error." };
  const data = parse(result.structuredContent);
  if (data === null) return { data: null, problem: "This result could not be shown as a screen. The answer in the chat has the details." };
  return { data, problem: null };
}

/** Calls one of this server's tools through the host, and reads the result like a tool result. */
export async function callTool<T>(
  app: App | null,
  name: string,
  args: Record<string, unknown>,
  parse: (value: unknown) => T | null,
): Promise<{ data: T | null; problem: string | null }> {
  if (!app) return { data: null, problem: "Not connected to the chat yet." };
  try {
    return readResult((await app.callServerTool({ name, arguments: args })) as ToolResultLike, parse);
  } catch (error) {
    return { data: null, problem: `The request did not complete (${error instanceof Error ? error.message : "unknown error"}). Try again.` };
  }
}

/** The frame around every widget: a title, the connection state and any problem. */
export function Frame<T>(props: { title: string; state: WidgetState<T>; children: ReactNode; waiting?: string }) {
  const { state } = props;
  return (
    <main className="widget" aria-busy={!state.connected}>
      <h1>{props.title}</h1>
      {state.connectError ? (
        <p className="problem" role="alert">Could not connect to the chat: {state.connectError.message}</p>
      ) : !state.connected ? (
        <p className="muted">Connecting…</p>
      ) : null}
      {state.problem ? <p className="problem" role="alert">{state.problem}</p> : null}
      {state.connected && state.data === null && state.problem === null ? <p className="muted">{props.waiting ?? "Waiting for data…"}</p> : null}
      {state.data !== null ? props.children : null}
    </main>
  );
}

