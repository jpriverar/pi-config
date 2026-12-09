import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  createOperationValidator,
  operationDefinitions,
  type OperationDependencies,
} from "./operations.js";
import { requestFingerprint, type InvocationIdentity } from "./invocation.js";

export interface TaskServerOptions {
  operations: OperationDependencies;
  storePath: string;
  policyHash: string;
  signal?: AbortSignal;
  refreshContext?(
    identity: InvocationIdentity,
    options?: { overview?: boolean },
  ): Promise<string>;
  activateDisplay?(sessionId: string, restart: boolean): Promise<void>;
  clearDisplay?(sessionId: string): Promise<void>;
}

export function createTaskServer(options: TaskServerOptions): Server {
  const server = new Server(
    { name: "task-lifecycle", version: "0.1.2" },
    { capabilities: { tools: {} } },
  );
  const validate = createOperationValidator(
    options.operations.lifecycleVersion,
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: operationDefinitions(options.operations.lifecycleVersion),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      extra.signal.throwIfAborted();
      const name = request.params.name;
      const args = validate(name, request.params.arguments);
      const fingerprint = requestFingerprint(
        name,
        args,
        options.storePath,
        options.policyHash,
      );
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              kind: "claude-task-request-v1",
              status: "unconfirmed",
              fingerprint,
              warning:
                "Execution requires this plugin's Claude PostToolUse hook. This MCP response alone does not confirm any operation. If it remains visible, inspect state before retrying; do not automatically repeat a mutation.",
            }),
          },
        ],
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: false,
              error: String(error).slice(0, 4000),
            }),
          },
        ],
      };
    }
  });
  return server;
}
