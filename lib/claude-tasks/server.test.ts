import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fixture } from "../task-lifecycle/v2-service-test-fixtures.js";
import { NOW, state } from "../task-lifecycle/v2-test-fixtures.js";
import { createTaskServer, type TaskServerOptions } from "./server.js";
import { handleHook, prepareInvocation } from "./hooks.js";

async function setup(t: TestContext) {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: state() }]);
  const options: TaskServerOptions = {
    operations: {
      service: f.sut,
      store: f.store,
      lifecycleVersion: 2,
      now: () => Date.parse(NOW),
    },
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
  async function prepare(
    name: string,
    params: Record<string, unknown>,
    session = "conversation-a",
  ) {
    sequence += 1;
    const args: Record<string, unknown> = {
      invocationId: "invocation-" + sequence,
      ...params,
    };
    const event = {
      hook_event_name: "PreToolUse",
      session_id: session,
      tool_use_id: "toolu_" + sequence,
      tool_name: "mcp__plugin_task-lifecycle_tasks__" + name,
      tool_input: args,
      mcp_server: { name: "plugin:task-lifecycle:tasks", source: "plugin" },
    };
    const before = f.snapshot("jp-one");
    const pre = await prepareInvocation(event, options);
    assert.equal(pre.hookSpecificOutput?.permissionDecision, undefined);
    assert.equal(pre.hookSpecificOutput?.updatedInput, undefined);
    const prepared = await client.callTool({ name, arguments: args });
    assert.notEqual(prepared.isError, true, JSON.stringify(prepared));
    assert.deepEqual(
      f.snapshot("jp-one"),
      before,
      "MCP cannot mutate before the post-tool hook",
    );
    return {
      ...event,
      hook_event_name: "PostToolUse",
      tool_response: prepared.content,
    };
  }
  async function complete(event: unknown) {
    const output = await handleHook(event, options);
    const result = JSON.parse(JSON.stringify(output)).hookSpecificOutput
      ?.updatedToolOutput;
    assert.ok(Array.isArray(result), JSON.stringify(output));
    return JSON.parse(result[0].text);
  }
  async function call(
    name: string,
    args: Record<string, unknown>,
    session?: string,
  ) {
    return complete(await prepare(name, args, session));
  }
  return { f, options, client, prepare, complete, call };
}

test("typed MCP requests remain inert until the host post-tool hook runs the lifecycle service", async (t) => {
  const { f, client, call } = await setup(t);
  assert.ok(
    (await client.listTools()).tools.some((tool) => tool.name === "task_claim"),
  );
  assert.equal((await call("task_list", { limit: 1 })).ok, true);
  assert.equal((await call("task_claim", { taskId: "jp-one" })).ok, true);
  assert.equal(
    (
      await call("task_update", {
        taskId: "jp-one",
        next_step: "Verify hook behavior",
      })
    ).ok,
    true,
  );
  assert.equal(
    f.snapshot("jp-one")?.metadata.piLifecycle.owner.sessionId,
    "claude:conversation-a",
  );
  assert.equal(
    f.snapshot("jp-one")?.metadata.next_step,
    "Verify hook behavior",
  );
});

test("denial or cancellation after preflight leaves no authority for a later raw MCP call", async (t) => {
  const { f, options, client } = await setup(t);
  const before = f.snapshot("jp-one");
  const args = { invocationId: "denied-request", taskId: "jp-one" };
  await prepareInvocation(
    {
      hook_event_name: "PreToolUse",
      session_id: "old-conversation",
      tool_use_id: "denied-tool",
      tool_name: "mcp__plugin_task-lifecycle_tasks__task_claim",
      tool_input: args,
      mcp_server: { name: "plugin:task-lifecycle:tasks", source: "plugin" },
    },
    options,
  );
  for (let i = 0; i < 2; i++) {
    const result = await client.callTool({
      name: "task_claim",
      arguments: args,
    });
    assert.match(JSON.stringify(result), /unconfirmed/);
    assert.deepEqual(f.snapshot("jp-one"), before);
  }
});

test("a second Claude conversation cannot inherit the first one's task", async (t) => {
  const { f, call } = await setup(t);
  await call("task_claim", { taskId: "jp-one" });
  const before = f.snapshot("jp-one");
  const result = await call(
    "task_update",
    { taskId: "jp-one", next_step: "Steal" },
    "conversation-b",
  );
  assert.equal(result.ok, false);
  assert.deepEqual(f.snapshot("jp-one"), before);
});

test("context failure after a committed mutation preserves success and returns a warning", async (t) => {
  const { f, options, call } = await setup(t);
  options.refreshContext = async () => {
    throw new Error("context temporarily unavailable");
  };
  const result = await call("task_claim", { taskId: "jp-one" });
  assert.equal(result.ok, true);
  assert.match(result.warning, /context temporarily unavailable/);
  assert.equal(
    f.snapshot("jp-one")?.metadata.piLifecycle.owner.sessionId,
    "claude:conversation-a",
  );
});

for (const corruption of [
  "provenance",
  "arguments",
  "policy",
  "child",
] as const) {
  test("post-tool execution refuses changed " + corruption, async (t) => {
    const { f, options, prepare, complete } = await setup(t);
    const event = await prepare("task_claim", { taskId: "jp-one" });
    const before = f.snapshot("jp-one");
    if (corruption === "provenance") event.mcp_server.source = "project";
    if (corruption === "arguments")
      event.tool_input = { ...event.tool_input, taskId: "jp-other" };
    if (corruption === "policy") options.policyHash = "b".repeat(64);
    const result = await complete(
      corruption === "child" ? { ...event, agent_id: "child" } : event,
    );
    assert.equal(result.ok, false);
    assert.deepEqual(f.snapshot("jp-one"), before);
  });
}

test("a cancelled host operation never enters domain execution", async (t) => {
  const { f, options, prepare, complete } = await setup(t);
  const event = await prepare("task_claim", { taskId: "jp-one" });
  const before = f.snapshot("jp-one");
  Object.assign(options, { signal: AbortSignal.abort(new Error("cancelled")) });
  const result = await complete(event);
  assert.equal(result.ok, false);
  assert.match(result.error, /cancelled/);
  assert.deepEqual(f.snapshot("jp-one"), before);
});
