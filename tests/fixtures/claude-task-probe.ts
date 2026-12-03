import { appendFile } from "node:fs/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createReceiptStore } from "../../lib/claude-tasks/receipts.js";

const receipts = createReceiptStore({ directory: process.env.PROBE_RECEIPTS! });
const server = new Server(
  { name: "task-lifecycle-probe", version: "0.0.0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "probe",
      description: "Read-only isolated lifecycle identity probe.",
      _meta: { "anthropic/alwaysLoad": true },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          requestId: { type: "string" },
          value: { type: "string" },
        },
        required: ["requestId", "value"],
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    if (request.params.name !== "probe") throw new Error("unexpected tool");
    const args = request.params.arguments!;
    const binding = await receipts.consume({
      requestId: String(args.requestId),
      toolName: "probe",
      args,
      store: process.env.PROBE_STORE!,
      policyHash: "a".repeat(64),
    });
    await appendFile(
      process.env.PROBE_TRACE!,
      JSON.stringify({ kind: "executed", binding, args }) + "\n",
    );
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            sessionId: binding.sessionId,
            value: args.value,
          }),
        },
      ],
    };
  } catch (error) {
    await appendFile(
      process.env.PROBE_TRACE!,
      JSON.stringify({ kind: "refused", error: String(error) }) + "\n",
    );
    return { isError: true, content: [{ type: "text", text: String(error) }] };
  }
});
await server.connect(new StdioServerTransport());
