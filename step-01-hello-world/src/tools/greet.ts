import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

// One Zod schema gives the TypeScript type, the runtime check and the JSON Schema the model sees.
const GreetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('The name of the person to greet, for example "Ayesha".'),
});

const GreetOutput = z.object({
  greeting: z.string().describe("The greeting text."),
});

export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for one person, by name. Use it when the user asks to greet someone or say hello to them.",
      inputSchema: GreetInput,
      outputSchema: GreetOutput,
      // Reads nothing outside this server and changes nothing, so the same name always gives the same answer.
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );
}
