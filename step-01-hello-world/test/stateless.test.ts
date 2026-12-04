import { describe, expect, it } from "vitest";
import { callTool } from "./mcp";

describe("stateless server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

    // All 20 requests are in flight at once, through the real /mcp endpoint.
    const responses = await Promise.all(names.map((name) => callTool("greet", { name })));

    responses.forEach((response, i) => {
      expect(response.status).toBe(200);
      // The response belongs to the request that asked for it...
      expect(response.body.id).toBe(response.id);
      expect(response.body.error).toBeUndefined();
      expect(response.body.result?.isError).not.toBe(true);
      // ...and carries that request's name, not another request's.
      expect(response.body.result?.structuredContent).toEqual({
        greeting: `Hello, ${names[i]}! Welcome to Stockroom.`,
      });
    });
  });
});
