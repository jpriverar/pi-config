import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "../task-lifecycle/v2-service-test-fixtures.js";
import { state, NOW } from "../task-lifecycle/v2-test-fixtures.js";
import { createWorkManagementSync } from "../work-management/sync.js";
import {
  newWorkManagementState,
  desiredWorkManagementStatus,
} from "../work-management/model.js";
import { target } from "../work-management/test-fixtures.js";
import { createOperationExecutor } from "./operations.js";

test("the existing Work Management worker selects Claude-owned records and preserves their destination", async (t) => {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: state() }]);
  f.records.get("jp-one")!.metadata.piWorkManagement = newWorkManagementState(
    target,
    "Approved outcome",
    "Same destination",
  );
  const execute = createOperationExecutor({
    service: f.sut,
    store: f.store,
    lifecycleVersion: 2,
    now: () => Date.parse(NOW),
  });
  await execute(
    "task_claim",
    { invocationId: "claim", taskId: "jp-one" },
    {
      sessionId: "claude:conversation",
      agentId: null,
      toolUseId: "toolu_claim",
    },
  );
  const sync = createWorkManagementSync({
    store: f.store,
    owner: { sessionId: "daemon", pid: process.pid, host: "test", started: 0 },
    now: () => Date.parse(NOW),
    retryBaseMs: 1000,
    retryMaxMs: 60000,
    readConfig: () => ({
      version: 1,
      ddAuthPath: "/nonexistent/dd-auth",
      curlPath: "/nonexistent/curl",
      workstreams: {},
    }),
    prepare: async () => {
      throw new Error("this compatibility check must not send to Datadog");
    },
    observe: async () => {
      throw new Error("this compatibility check must not query Datadog");
    },
  });
  assert.deepEqual(await sync.candidates(), ["jp-one"]);
  const record = await f.store.show("jp-one");
  assert.equal(
    desiredWorkManagementStatus(target, record.lifecycle),
    "In Progress",
  );
  assert.deepEqual(
    (record.metadata.piWorkManagement as { target: unknown }).target,
    target,
  );
});
