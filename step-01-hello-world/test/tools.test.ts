import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, mcpRequest } from "./mcp";

interface ListedTool {
  name: string;
  annotations?: { readOnlyHint?: boolean };
}

describe("tools/list", () => {
  it("lists greet and get_time as read-only tools", async () => {
    const response = await mcpRequest<{ tools: ListedTool[] }>("tools/list");
    expect(response.status).toBe(200);

    const tools = response.body.result?.tools ?? [];
    expect(tools.map((tool) => tool.name).sort()).toEqual(["get_time", "greet"]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
  });
});

describe("greet", () => {
  it("greets by name, trimming spaces", async () => {
    const response = await callTool("greet", { name: "  Ayesha  " });
    expect(response.body.result?.structuredContent).toEqual({
      greeting: "Hello, Ayesha! Welcome to Stockroom.",
    });
  });

  it("returns a recoverable error for an empty name", async () => {
    const response = await callTool("greet", { name: "   " });
    expect(response.body.result?.isError).toBe(true);
  });
});

describe("get_time", () => {
  it("defaults to UTC", async () => {
    const response = await callTool("get_time", {});
    const output = response.body.result?.structuredContent;
    expect(output?.timezone).toBe("UTC");
    expect(typeof output?.iso).toBe("string");
  });

  it("answers for a named time zone", async () => {
    const response = await callTool("get_time", { timezone: "Asia/Karachi" });
    expect(response.body.result?.isError).not.toBe(true);
    expect(response.body.result?.structuredContent?.timezone).toBe("Asia/Karachi");
  });

  it("returns a recoverable error for an unknown time zone", async () => {
    const response = await callTool("get_time", { timezone: "Mars/Olympus_Mons" });
    expect(response.body.result?.isError).toBe(true);
    expect(response.body.result?.content[0]?.text).toContain("not a valid IANA time zone");
  });
});

describe("routing", () => {
  it("answers 404 outside /mcp", async () => {
    const response = await exports.default.fetch("http://example.com/");
    expect(response.status).toBe(404);
  });
});
