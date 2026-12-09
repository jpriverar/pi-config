import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { buildClaudeTasks } from "../scripts/build-claude-tasks.mjs";

const exec = promisify(execFile);

test("packaged plugin runs outside the checkout without node_modules", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "claude-task package "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const built = await buildClaudeTasks({ outdir: join(root, "marketplace") });
  const manifest = JSON.parse(
    await readFile(
      join(built.pluginRoot, ".claude-plugin/plugin.json"),
      "utf8",
    ),
  );
  assert.equal(manifest.name, "task-lifecycle");
  for (const skill of [
    "development-workflow",
    "correctness-review",
    "explaining-technical-work",
  ]) {
    const source = new URL(`../skills/${skill}/`, import.meta.url);
    const files = await readdir(source, {
      recursive: true,
      withFileTypes: true,
    });
    for (const file of files.filter((entry) => entry.isFile())) {
      const path = join(file.parentPath, file.name);
      const filename = relative(fileURLToPath(source), path);
      assert.equal(
        await readFile(
          join(built.pluginRoot, "skills", skill, filename),
          "utf8",
        ),
        await readFile(path, "utf8"),
        `${skill}/${filename} must match the shared source`,
      );
    }
  }
  const mcp = JSON.parse(
    await readFile(join(built.pluginRoot, ".mcp.json"), "utf8"),
  );
  assert.equal(mcp.mcpServers.tasks.command, "node");
  const hooks = JSON.parse(
    await readFile(join(built.pluginRoot, "hooks/hooks.json"), "utf8"),
  );
  assert.ok(hooks.hooks.PreToolUse);
  assert.ok(hooks.hooks.PostToolUse);
  assert.ok(hooks.hooks.SessionStart);
  const store = join(root, "store");
  await mkdir(store);
  const policy = join(root, "policy.json");
  await writeFile(
    policy,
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
  const config = join(root, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      version: 1,
      store,
      lifecycleConfigPath: policy,
      // Legacy field from before the worktree pool was removed; the runtime must ignore it.
      poolConfigPath: join(root, "removed-pool.json"),
      stateDirectory: join(root, "state"),
    }),
  );
  const result = await exec(
    process.execPath,
    [join(built.pluginRoot, "runtime.mjs"), "status", "--config", config],
    { cwd: root, env: { PATH: process.env.PATH, HOME: root }, timeout: 15000 },
  );
  assert.equal(JSON.parse(result.stdout).lifecycleVersion, 2);
  const client = new Client({ name: "packaged-host", version: "1" });
  const env = { PATH: process.env.PATH!, HOME: root };
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [
          join(built.pluginRoot, "runtime.mjs"),
          "serve",
          "--config",
          config,
        ],
        env,
      }),
    );
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    assert.ok(tools.includes("task_claim"));
    assert.deepEqual(
      tools.filter((name) => name.startsWith("worktree_")),
      [],
    );
    const args = { invocationId: "package-probe", taskId: "not-a-real-task" };
    const prepared = await client.callTool({
      name: "task_claim",
      arguments: args,
    });
    assert.notEqual(prepared.isError, true);
    assert.match(JSON.stringify(prepared), /unconfirmed/);
    assert.deepEqual(await readdir(store), [], "raw MCP must not touch Beads");
    const hook = exec(
      process.execPath,
      [join(built.pluginRoot, "runtime.mjs"), "hook", "--config", config],
      { cwd: root, env, timeout: 15000 },
    );
    hook.child.stdin?.end(
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "package-test",
        tool_use_id: "toolu_package",
        tool_name: "mcp__plugin_task-lifecycle_tasks__task_claim",
        tool_input: args,
        tool_response: prepared.content,
        mcp_server: { name: "plugin:task-lifecycle:tasks", source: "project" },
      }),
    );
    const output = JSON.parse((await hook).stdout).hookSpecificOutput
      .updatedToolOutput;
    assert.equal(JSON.parse(output[0].text).outcome, "not-executed");
    assert.deepEqual(await readdir(store), []);
  } finally {
    await client.close();
  }
  const startup = exec(
    process.execPath,
    [
      join(built.pluginRoot, "runtime.mjs"),
      "hook",
      "--config",
      join(root, "missing.json"),
    ],
    { cwd: root, env, timeout: 15000 },
  );
  startup.child.stdin?.end(
    JSON.stringify({
      hook_event_name: "SessionStart",
      session_id: "unavailable",
    }),
  );
  const context = JSON.parse((await startup).stdout).hookSpecificOutput
    .additionalContext;
  assert.match(context, /task-lifecycle:development-workflow/);
  assert.match(
    context,
    /Task context is unavailable; no ownership was inferred/,
  );
  const validation = await exec(
    "claude",
    ["plugin", "validate", built.pluginRoot],
    { timeout: 15000 },
  );
  assert.match(validation.stdout + validation.stderr, /valid|passed/i);
});
