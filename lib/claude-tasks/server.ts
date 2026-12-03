import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  createOperationExecutor,
  createOperationValidator,
  operationDefinitions,
  isReadOnlyOperation,
  type OperationDependencies,
} from "./operations.js";
import { createReceiptStore, type InvocationIdentity } from "./receipts.js";

export interface TaskServerOptions {
  operations: OperationDependencies;
  receipts: ReturnType<typeof createReceiptStore>;
  storePath: string;
  policyHash: string;
  refreshContext?(identity: InvocationIdentity): Promise<string>;
  clearDisplay?(): Promise<void>;
}

export function createTaskServer(options: TaskServerOptions): Server {
  const server = new Server(
    { name: "task-lifecycle", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  const execute = createOperationExecutor(options.operations);
  const validate = createOperationValidator(
    options.operations.lifecycleVersion,
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: operationDefinitions(options.operations.lifecycleVersion),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const name = request.params.name;
      const args = validate(name, request.params.arguments);
      const binding = await options.receipts.consume({
        requestId: args.invocationId,
        toolName: name,
        args,
        store: options.storePath,
        policyHash: options.policyHash,
      });
      const result = await execute(name, args, binding);
      let context: string | undefined;
      let warning: string | undefined;
      if (options.refreshContext && !isReadOnlyOperation(name, args)) {
        try {
          context = await options.refreshContext(binding);
        } catch (error) {
          warning =
            "Operation succeeded; context refresh failed: " +
            String(error).slice(0, 1000);
        }
      }
      const output = JSON.stringify({ ok: true, result, context, warning });
      return {
        content: [
          {
            type: "text",
            text:
              output.length <= 48_000
                ? output
                : JSON.stringify({
                    ok: true,
                    resultOmitted: true,
                    warning:
                      "Operation succeeded but its result exceeds the output budget. Inspect the task before further action; do not repeat a mutation to retrieve its result.",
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
