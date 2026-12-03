import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createClaudeRuntime } from "./runtime.js";
import { handleHook } from "./hooks.js";

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "claude-display-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, "store");
  await mkdir(store);
  const lifecycleConfigPath = join(root, "lifecycle.json");
  const poolConfigPath = join(root, "pool.json");
  await writeFile(
    lifecycleConfigPath,
    JSON.stringify({
      version: 1,
      lifecycleWriteVersion: 2,
      executionTimeoutMs: 60000,
      activityWriteIntervalMs: 1000,
      sessionReconcileLimit: 10,
      sessionPrCheckLimit: 5,
      prPollIntervalMs: 1000,
      maxBackoffMs: 60000,
      warningErrorCount: 3,
    }),
  );
  await writeFile(poolConfigPath, "{}");
  const config = join(root, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      version: 1,
      store,
      lifecycleConfigPath,
      poolConfigPath,
      stateDirectory: join(root, "state"),
    }),
  );
  const reports: string[] = [];
  async function runtime(label: string) {
    const value = await createClaudeRuntime(config, undefined, {
      key: "test-socket\0test-pane",
      send: async (tokens) => {
        reports.push(
          label + (tokens.displayAgent === null ? ":clear" : ":publish"),
        );
        return true;
      },
    });
    value.beads.listIssues = async () => ({ ok: true, value: [] });
    value.catalog.read = async () => null;
    return value;
  }
  return { runtime, reports };
}

for (const replacementId of ["replacement", "same-session"]) {
  test(
    "an ended generation cannot publish or clear its replacement: " +
      replacementId,
    async (t) => {
      const f = await setup(t);
      const old = await f.runtime("old");
      await handleHook(
        { hook_event_name: "SessionStart", session_id: "same-session" },
        old,
      );
      await handleHook(
        { hook_event_name: "SessionEnd", session_id: "same-session" },
        old,
      );
      const replacement = await f.runtime("replacement");
      await handleHook(
        { hook_event_name: "SessionStart", session_id: replacementId },
        replacement,
      );
      await old.refreshContext({
        sessionId: "claude:same-session",
        agentId: null,
        toolUseId: "late-operation",
      });
      await handleHook(
        { hook_event_name: "SessionEnd", session_id: "same-session" },
        old,
      );
      assert.deepEqual(f.reports, [
        "old:publish",
        "old:clear",
        "replacement:publish",
      ]);
    },
  );
}

test("an older context read cannot overwrite a newer read in the same generation", async (t) => {
  const f = await setup(t);
  const start = await f.runtime("start");
  await handleHook(
    { hook_event_name: "SessionStart", session_id: "session" },
    start,
  );
  const old = await f.runtime("old");
  let entered!: () => void;
  let unblock!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  old.beads.listIssues = async () => {
    entered();
    await new Promise<void>((resolve) => {
      unblock = resolve;
    });
    return { ok: true, value: [] };
  };
  const identity = {
    sessionId: "claude:session",
    agentId: null,
    toolUseId: "context",
  };
  const pending = old.refreshContext(identity);
  await waiting;
  const latest = await f.runtime("latest");
  await latest.refreshContext(identity);
  unblock();
  await pending;
  assert.deepEqual(f.reports, ["start:publish", "latest:publish"]);
});

for (const hookEvent of ["SessionStart", "UserPromptSubmit"]) {
  test(
    "delayed " + hookEvent + " cannot reactivate an ended generation",
    async (t) => {
      const f = await setup(t);
      const running = await f.runtime("running");
      await handleHook(
        { hook_event_name: "SessionStart", session_id: "session" },
        running,
      );
      const delayed = await f.runtime("delayed");
      const ending = await f.runtime("ending");
      await handleHook(
        { hook_event_name: "SessionEnd", session_id: "session" },
        ending,
      );
      await handleHook(
        { hook_event_name: hookEvent, session_id: "session" },
        delayed,
      );
      assert.deepEqual(f.reports, ["running:publish", "ending:clear"]);
      const resumed = await f.runtime("resumed");
      await handleHook(
        { hook_event_name: "SessionStart", session_id: "session" },
        resumed,
      );
      assert.deepEqual(f.reports, [
        "running:publish",
        "ending:clear",
        "resumed:publish",
      ]);
    },
  );
}
