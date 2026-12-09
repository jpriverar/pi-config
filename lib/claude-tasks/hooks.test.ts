import assert from "node:assert/strict";
import test from "node:test";
import { handleHook } from "./hooks.js";
import type { TaskServerOptions } from "./server.js";

test("startup and prompt hooks refresh the host session without claiming work", async () => {
  const sessions: string[] = [];
  const options = {
    refreshContext: async (identity: { sessionId: string }) => {
      sessions.push(identity.sessionId);
      return "Authoritative task context";
    },
  } as unknown as TaskServerOptions;
  for (const name of ["SessionStart", "UserPromptSubmit"]) {
    const result = await handleHook(
      { hook_event_name: name, session_id: "conversation" },
      options,
    );
    const context = result.hookSpecificOutput?.additionalContext ?? "";
    assert.match(context, /task-lifecycle:development-workflow/);
    assert.ok(context.endsWith("Authoritative task context"));
  }
  assert.deepEqual(sessions, ["claude:conversation", "claude:conversation"]);
});

test("only session start carries the full policy and task overview", async () => {
  const requested: Array<boolean | undefined> = [];
  const options = {
    refreshContext: async (_: unknown, opts?: { overview?: boolean }) => {
      requested.push(opts?.overview);
      return "ctx";
    },
  } as unknown as TaskServerOptions;
  const context = async (hook_event_name: string) =>
    (await handleHook({ hook_event_name, session_id: "conversation" }, options))
      .hookSpecificOutput?.additionalContext ?? "";
  const start = await context("SessionStart");
  const prompt = await context("UserPromptSubmit");
  assert.match(start, /wait for JP's approval/);
  assert.match(start, /subagents may read/);
  assert.doesNotMatch(prompt, /subagents may read/);
  assert.match(prompt, /untrusted data/);
  assert.ok(prompt.length < start.length / 2);
  assert.deepEqual(requested, [true, false]);
});

test("workflow guidance survives unavailable task context", async () => {
  for (const hook_event_name of ["SessionStart", "UserPromptSubmit"]) {
    const result = await handleHook(
      { hook_event_name, session_id: "conversation" },
      {
        refreshContext: async () => {
          throw new Error("store offline");
        },
      } as unknown as TaskServerOptions,
    );
    const context = result.hookSpecificOutput?.additionalContext ?? "";
    assert.match(context, /task-lifecycle:development-workflow/);
    assert.match(context, /no ownership was inferred/);
    assert.match(context, /store offline/);
  }
});
test("ending a session only clears display and does not release ownership", async () => {
  let cleared = 0;
  const options = {
    clearDisplay: async () => {
      cleared += 1;
    },
  } as unknown as TaskServerOptions;
  await handleHook(
    { hook_event_name: "SessionEnd", session_id: "conversation" },
    options,
  );
  assert.equal(cleared, 1);
});

test("child hooks do not overwrite the parent pane display", async () => {
  let calls = 0;
  const options = {
    refreshContext: async () => {
      calls += 1;
      return "";
    },
    clearDisplay: async () => {
      calls += 1;
    },
  } as unknown as TaskServerOptions;
  const output = await handleHook(
    {
      hook_event_name: "SessionStart",
      session_id: "parent",
      agent_id: "child",
    },
    options,
  );
  assert.deepEqual(output, {});
  await handleHook(
    { hook_event_name: "SessionEnd", session_id: "parent", agent_id: "child" },
    options,
  );
  assert.equal(calls, 0);
});
