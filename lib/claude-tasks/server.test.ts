import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fixture } from "../task-lifecycle/v2-service-test-fixtures.js";
import { NOW, state } from "../task-lifecycle/v2-test-fixtures.js";
import { createReceiptStore } from "./receipts.js";
import { createTaskServer, type TaskServerOptions } from "./server.js";
import { prepareInvocation } from "./hooks.js";

async function setup(t: TestContext) {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: state() }]);
  const options: TaskServerOptions = {
    operations: {
      service: f.sut,
      store: f.store,
      lifecycleVersion: 2,
      now: () => Date.parse(NOW),
    },
    receipts: createReceiptStore({ directory: join(f.storePath, "receipts") }),
    storePath: f.storePath,
    policyHash: "a".repeat(64),
  };
  const server = createTaskServer(options);
  const client = new Client({ name: "test-host", version: "1" });
  const [serverTransport, clientTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  let sequence = 0;
  async function call(
    name: string,
    params: Record<string, unknown>,
    hook = true,
    session = "conversation-a",
  ) {
    sequence += 1;
    const args = { invocationId: "invocation-" + sequence, ...params };
    if (hook) {
      const output = await prepareInvocation(
        {
          hook_event_name: "PreToolUse",
          session_id: session,
          tool_use_id: "toolu_" + sequence,
          tool_name: "mcp__plugin_task-lifecycle_tasks__" + name,
          tool_input: args,
          mcp_server: { name: "plugin:task-lifecycle:tasks", source: "plugin" },
        },
        options,
      );
      assert.equal(
        output.hookSpecificOutput?.permissionDecision,
        undefined,
        JSON.stringify(output),
      );
      assert.equal(output.hookSpecificOutput?.updatedInput, undefined);
    }
    return client.callTool({ name, arguments: args });
  }
  return { f, options, client, call };
}

test("MCP list, claim and update run through the existing lifecycle service", async (t) => {
  const { f, client, call } = await setup(t);
  assert.ok(
    (await client.listTools()).tools.some((tool) => tool.name === "task_claim"),
  );
  const list = await call("task_list", { limit: 1 });
  assert.notEqual(list.isError, true);
  const claimed = await call("task_claim", { taskId: "jp-one" });
  assert.notEqual(claimed.isError, true, JSON.stringify(claimed));
  const updated = await call("task_update", {
    taskId: "jp-one",
    next_step: "Verify MCP behavior",
  });
  assert.notEqual(updated.isError, true, JSON.stringify(updated));
  assert.equal(
    f.snapshot("jp-one")?.metadata.piLifecycle.owner.sessionId,
    "claude:conversation-a",
  );
  assert.equal(f.snapshot("jp-one")?.metadata.next_step, "Verify MCP behavior");
});

test("an MCP call without its hook binding cannot mutate a task", async (t) => {
  const { f, call } = await setup(t);
  const before = f.snapshot("jp-one");
  const result = await call("task_claim", { taskId: "jp-one" }, false);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /missing invocation receipt/);
  assert.deepEqual(f.snapshot("jp-one"), before);
});

test("a second Claude conversation cannot inherit the first one's task", async (t) => {
  const { f, call } = await setup(t);
  await call("task_claim", { taskId: "jp-one" });
  const before = f.snapshot("jp-one");
  const result = await call(
    "task_update",
    { taskId: "jp-one", next_step: "Steal" },
    true,
    "conversation-b",
  );
  assert.equal(result.isError, true);
  assert.deepEqual(f.snapshot("jp-one"), before);
});

test("context failure after a committed mutation does not turn success into a retryable failure", async (t) => {
  const { f, options, call } = await setup(t);
  options.refreshContext = async () => {
    throw new Error("context temporarily unavailable");
  };
  const result = await call("task_claim", { taskId: "jp-one" });
  assert.notEqual(result.isError, true);
  assert.match(JSON.stringify(result), /context temporarily unavailable/);
  assert.equal(
    f.snapshot("jp-one")?.metadata.piLifecycle.owner.sessionId,
    "claude:conversation-a",
  );
});

test("hook provenance failures deny instead of issuing authority or auto-approving", async (t) => {
  const { options } = await setup(t);
  const output = await prepareInvocation(
    {
      hook_event_name: "PreToolUse",
      session_id: "conversation-a",
      tool_use_id: "toolu_fake",
      tool_name: "mcp__plugin_task-lifecycle_tasks__task_claim",
      tool_input: { invocationId: "invocation-fake", taskId: "jp-one" },
      mcp_server: { name: "plugin:task-lifecycle:tasks", source: "project" },
    },
    options,
  );
  assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
});
