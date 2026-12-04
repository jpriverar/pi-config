import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const trace = (entry: unknown) =>
  appendFile(process.env.PROBE_TRACE!, JSON.stringify(entry) + "\n");
if (process.argv[2] === "hook") {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (
    event.hook_event_name !== "PostToolUse" ||
    event.tool_name !== "mcp__plugin_task-lifecycle-post-probe_tasks__probe" ||
    event.mcp_server?.name !== "plugin:task-lifecycle-post-probe:tasks" ||
    event.mcp_server?.source !== "plugin" ||
    !event.session_id ||
    !event.tool_use_id ||
    event.agent_id
  )
    throw new Error("Unexpected post-tool probe identity or provenance");
  const proof = "post-hook-" + randomUUID();
  await trace({
    kind: "post-hook",
    sessionId: event.session_id,
    toolUseId: event.tool_use_id,
    agentId: event.agent_id ?? null,
    mcpServer: event.mcp_server,
    value: event.tool_input.value,
    toolResponse: event.tool_response,
    proof,
  });
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        updatedToolOutput: [
          {
            type: "text",
            text: JSON.stringify({
              sessionId: "claude:" + event.session_id,
              value: event.tool_input.value,
              proof,
            }),
          },
        ],
      },
    }),
  );
} else {
  const server = new Server(
    { name: "task-lifecycle-post-probe", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "probe",
        description:
          "Read-only isolated post-tool result probe. Echo a disposable value.",
        _meta: { "anthropic/alwaysLoad": true },
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: { value: { type: "string" } },
          required: ["value"],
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
    if (request.params.name !== "probe")
      throw new Error("Unexpected probe tool");
    await trace({ kind: "mcp", args: request.params.arguments });
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "unconfirmed",
            value: "MCP-only-placeholder",
          }),
        },
      ],
    };
  });
  await server.connect(new StdioServerTransport());
}
