import assert from "node:assert/strict";
import test from "node:test";
import { createHerdrMetadataSender } from "../../extensions/project-status/herdr-transport.js";
import { taskTokens } from "../../extensions/project-status/herdr-values.js";

const env = {
  HERDR_ENV: "1",
  HERDR_PANE_ID: "pane-one",
  HERDR_SOCKET_PATH: "/test/socket",
};

test("Claude publication preserves runtime tokens and uses a distinct source", async () => {
  const calls: readonly string[][] = [];
  const sender = createHerdrMetadataSender(
    env,
    async (_command, args) => {
      (calls as string[][]).push([...args]);
      return {
        stdout:
          args[0] === "plugin"
            ? JSON.stringify({ result: { plugins: [] } })
            : "",
      };
    },
    { agent: "claude", source: "jp:claude-tasks", taskOnly: true },
  );
  assert.ok(sender);
  assert.equal(
    await sender(
      {
        ...taskTokens({
          state: "assigned",
          label: "Deliver outcome",
          taskId: "jp-one",
          phase: "active",
          project: "Tooling",
          area: "Developer Tooling",
        }),
        displayAgent: "jp-one • Deliver outcome",
        pi_model: null,
        pi_context_warning: null,
        pi_context_critical: null,
        pi_waiting: null,
      },
      100,
      new AbortController().signal,
    ),
    true,
  );
  const args = calls[0];
  assert.equal(args[args.indexOf("--source") + 1], "jp:claude-tasks");
  assert.equal(args[args.indexOf("--agent") + 1], "claude");
  assert.ok(args.includes("task_lifecycle_source=jp:claude-tasks"));
  assert.ok(args.includes("pi_task_id=jp-one"));
  assert.ok(args.includes("pi_project=Tooling"));
  assert.ok(args.includes("pi_area=Developer Tooling"));
  for (const key of [
    "pi_model",
    "pi_context_warning",
    "pi_context_critical",
    "pi_waiting",
    "pi_workspace",
  ])
    assert.equal(
      args.some((value) => value === key || value.startsWith(key + "=")),
      false,
      key,
    );
});
