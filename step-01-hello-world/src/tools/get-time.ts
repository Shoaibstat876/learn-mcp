import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

const GetTimeInput = z.object({
  timezone: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('An IANA time zone name, for example "Asia/Karachi" or "Europe/London". Defaults to "UTC".'),
});

const GetTimeOutput = z.object({
  timezone: z.string().describe("The IANA time zone used."),
  iso: z.string().describe("The current instant in ISO 8601 format, in UTC."),
  local: z.string().describe("The current date and time, written out in that time zone."),
});

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time in a time zone. Use it when the user asks what time or what date it is, here or somewhere else.",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      // Read-only, but not idempotent: the answer changes every second.
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone = "UTC" }) => {
      let formatter: Intl.DateTimeFormat;
      try {
        formatter = new Intl.DateTimeFormat("en-US", {
          timeZone: timezone,
          dateStyle: "full",
          timeStyle: "long",
        });
      } catch {
        // A recoverable error the model can read and fix, rather than an opaque exception.
        return {
          content: [
            {
              type: "text",
              text: `"${timezone}" is not a valid IANA time zone. Try a name such as "Asia/Karachi", "Europe/London" or "UTC".`,
            },
          ],
          isError: true,
        };
      }

      const now = new Date();
      const output = { timezone, iso: now.toISOString(), local: formatter.format(now) };
      return {
        content: [{ type: "text", text: `It is ${output.local} in ${timezone}.` }],
        structuredContent: output,
      };
    },
  );
}
