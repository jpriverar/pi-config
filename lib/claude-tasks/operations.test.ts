import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "../task-lifecycle/v2-service-test-fixtures.js";
import { state, withCheck, NOW } from "../task-lifecycle/v2-test-fixtures.js";
import { createOperationExecutor, operationDefinitions } from "./operations.js";
import type { InvocationIdentity } from "./invocation.js";

test("the selected writer exposes its own lifecycle surface without conversion", () => {
  const legacy = operationDefinitions(1).map((tool) => tool.name);
  const durable = operationDefinitions(2).map((tool) => tool.name);
  assert.ok(legacy.includes("task_wait"));
  assert.ok(!legacy.includes("task_block"));
  assert.ok(durable.includes("task_block"));
  assert.ok(!durable.includes("task_wait"));
});

const identity: InvocationIdentity = {
  sessionId: "claude:main",
  agentId: null,
  toolUseId: "toolu_test",
};

function executor(f: Awaited<ReturnType<typeof fixture>>) {
  const execute = createOperationExecutor({
    service: f.sut,
    store: f.store,
    lifecycleVersion: 2,
    now: () => Date.parse(NOW),
  });
  let sequence = 0;
  return (name: string, args: Record<string, unknown>, actor = identity) => {
    sequence += 1;
    return execute(
      name,
      { invocationId: "invocation-" + sequence, ...args },
      {
        ...actor,
        toolUseId: "toolu_" + sequence,
      },
    );
  };
}

test("Claude uses the existing owner and explicit lifecycle transitions", async (t) => {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: state() }]);
  const execute = executor(f);
  await execute("task_claim", { taskId: "jp-one" });
  assert.equal(
    f.snapshot("jp-one")?.metadata.piLifecycle.owner.sessionId,
    "claude:main",
  );
  await execute("task_update", {
    taskId: "jp-one",
    next_step: "Verify the outcome",
  });
  assert.equal(f.snapshot("jp-one")?.metadata.next_step, "Verify the outcome");
  await execute("task_close", {
    taskId: "jp-one",
    kind: "completed",
    reason: "Verified",
  });
  assert.equal(f.snapshot("jp-one")?.metadata.piLifecycle.phase, "done");
  assert.equal(
    f.snapshot("jp-one")?.metadata.piLifecycle.owner.sessionId,
    "claude:main",
  );
  await execute("task_release", { taskId: "jp-one", reason: "Clean handoff" });
  assert.equal(f.snapshot("jp-one")?.metadata.piLifecycle.owner, null);
});

test("Claude cannot claim a task owned by a Pi conversation", async (t) => {
  const f = await fixture(t, [
    {
      id: "jp-one",
      lifecycle: state({
        phase: "active",
        owner: {
          sessionId: "pi-existing-session",
          claimedAt: NOW,
          lastActivityAt: NOW,
        },
      }),
    },
  ]);
  const before = f.snapshot("jp-one");
  await assert.rejects(
    executor(f)("task_claim", { taskId: "jp-one" }),
    /own|claim/i,
  );
  assert.deepEqual(f.snapshot("jp-one"), before);
});

test("subagents may read but cannot mutate their parent's task", async (t) => {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: state() }]);
  const execute = executor(f);
  const child = { ...identity, agentId: "agent-child" };
  await execute("task_get", { taskId: "jp-one" }, child);
  const before = f.snapshot("jp-one");
  await assert.rejects(
    execute("task_claim", { taskId: "jp-one" }, child),
    /main conversation/,
  );
  assert.deepEqual(f.snapshot("jp-one"), before);
});

test("model-supplied owner fields are rejected before the service writes", async (t) => {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: state() }]);
  await assert.rejects(
    executor(f)("task_claim", {
      taskId: "jp-one",
      sessionId: "pi-existing-session",
    }),
    /invalid arguments/,
  );
  assert.equal(f.writes.length, 0);
});

test("semantic operation identity survives a new transport invocation", async (t) => {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: state() }]);
  const execute = executor(f);
  await execute("task_claim", {
    taskId: "jp-one",
    operationId: "durable-claim",
  });
  const before = f.snapshot("jp-one");
  await execute("task_claim", {
    taskId: "jp-one",
    operationId: "durable-claim",
  });
  assert.deepEqual(f.snapshot("jp-one"), before);
});

test("create, journal and artifacts preserve the existing lifecycle data", async (t) => {
  const f = await fixture(t, []);
  const execute = executor(f);
  const created = (await execute("task_create", {
    title: "Deliver outcome",
    why: "Approved work",
    needs_jp: false,
    workstream: "test",
  })) as { id: string };
  await execute("task_claim", { taskId: created.id });
  await execute("task_log", {
    taskId: created.id,
    message: "Validation started",
  });
  await execute("task_attach_artifact", {
    taskId: created.id,
    artifactId: "report",
    kind: "document",
    uri: "https://example.invalid/report",
    title: "Evidence",
    role: "evidence",
  });
  assert.equal(f.comments[0].message, "Validation started");
  assert.equal(
    f.snapshot(created.id)?.metadata.piLifecycle.artifacts[0].id,
    "report",
  );
});

test("block and resume preserve completion requirements without implicit restart", async (t) => {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: state() }]);
  const execute = executor(f);
  await execute("task_claim", { taskId: "jp-one" });
  await execute("task_block", {
    taskId: "jp-one",
    reason: "Await review",
    condition: {
      kind: "check",
      purpose: "completion",
      check: {
        id: "review",
        kind: "manual",
        targetArtifactIds: [],
        predicate: {},
        onSatisfied: "actionable",
        wakeOn: [],
      },
    },
  });
  await execute("task_claim", { taskId: "jp-one" });
  assert.equal(f.snapshot("jp-one")?.metadata.piLifecycle.phase, "waiting");
  await execute("task_resume", {
    taskId: "jp-one",
    reason: "Address feedback",
  });
  assert.equal(f.snapshot("jp-one")?.metadata.piLifecycle.phase, "active");
  assert.equal(
    f.snapshot("jp-one")?.metadata.piLifecycle.activeCheck.id,
    "review",
  );
  await assert.rejects(
    execute("task_close", {
      taskId: "jp-one",
      kind: "completed",
      reason: "Not actually reviewed",
    }),
    /condition|requirement/,
  );
});

test("condition changes remain exclusive of content edits", async (t) => {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: state() }]);
  const execute = executor(f);
  await execute("task_claim", { taskId: "jp-one" });
  const before = f.snapshot("jp-one");
  await assert.rejects(
    execute("task_update", {
      taskId: "jp-one",
      description: "Changed",
      condition: { kind: "clear", reason: "Not combined" },
    }),
    /exclusive|combine/,
  );
  assert.deepEqual(f.snapshot("jp-one"), before);
});

test("defer and reopen retain ownership and require explicit resume", async (t) => {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: state() }]);
  const execute = executor(f);
  await execute("task_claim", { taskId: "jp-one" });
  await execute("task_defer", { taskId: "jp-one", reason: "Park work" });
  assert.equal(f.snapshot("jp-one")?.metadata.piLifecycle.phase, "deferred");
  await execute("task_reopen", {
    taskId: "jp-one",
    reason: "Continue approved work",
  });
  assert.equal(f.snapshot("jp-one")?.metadata.piLifecycle.phase, "actionable");
  assert.equal(
    f.snapshot("jp-one")?.metadata.piLifecycle.owner.sessionId,
    "claude:main",
  );
  await execute("task_resume", { taskId: "jp-one", reason: "Begin execution" });
  assert.equal(f.snapshot("jp-one")?.metadata.piLifecycle.phase, "active");
});

test("manual reconciliation binds the current check and preserves exact retries", async (t) => {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: withCheck() }]);
  const requests: any[] = [];
  const execute = createOperationExecutor({
    service: f.sut,
    store: f.store,
    lifecycleVersion: 2,
    now: () => Date.parse(NOW),
    reconcile: async (request) => {
      requests.push(request);
      return {};
    },
  });
  await execute(
    "task_reconcile",
    { invocationId: "first", taskId: "jp-one", manualOutcome: "satisfied" },
    identity,
  );
  assert.equal(requests[0].requestId, "toolu_test");
  assert.match(requests[0].expectedCheckFingerprint, /^[a-f0-9]{64}$/);
  await assert.rejects(
    execute(
      "task_reconcile",
      {
        invocationId: "bad-retry",
        taskId: "jp-one",
        manualOutcome: "satisfied",
        requestId: "original",
      },
      identity,
    ),
    /fingerprint/,
  );
  await execute(
    "task_reconcile",
    {
      invocationId: "retry",
      taskId: "jp-one",
      manualOutcome: "satisfied",
      requestId: "original",
      expectedCheckFingerprint: "a".repeat(64),
    },
    identity,
  );
  assert.equal(requests[1].requestId, "original");
  assert.equal(requests[1].expectedCheckFingerprint, "a".repeat(64));
});

test("task_reconcile keeps its durable requestId separate from invocationId", async (t) => {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: state() }]);
  const requests: unknown[] = [];
  const execute = createOperationExecutor({
    service: f.sut,
    store: f.store,
    lifecycleVersion: 2,
    now: () => Date.parse(NOW),
    reconcile: async (request) => {
      requests.push(request);
      return { outcome: "observed" };
    },
  });
  await execute(
    "task_reconcile",
    {
      invocationId: "fresh-invocation",
      taskId: "jp-one",
      requestId: "durable-reconcile",
    },
    identity,
  );
  assert.deepEqual(requests, [
    { taskId: "jp-one", requestId: "durable-reconcile" },
  ]);
});
