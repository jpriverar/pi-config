import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const mcp = JSON.parse(
    await readFile(join(built.pluginRoot, ".mcp.json"), "utf8"),
  );
  assert.equal(mcp.mcpServers.tasks.command, "node");
  const hooks = JSON.parse(
    await readFile(join(built.pluginRoot, "hooks/hooks.json"), "utf8"),
  );
  assert.ok(hooks.hooks.PreToolUse);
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
  const pool = join(root, "pool.json");
  await writeFile(pool, "{}");
  const config = join(root, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      version: 1,
      store,
      lifecycleConfigPath: policy,
      poolConfigPath: pool,
      receiptDirectory: join(root, "receipts"),
    }),
  );
  const result = await exec(
    process.execPath,
    [join(built.pluginRoot, "runtime.mjs"), "status", "--config", config],
    { cwd: root, env: { PATH: process.env.PATH, HOME: root }, timeout: 15000 },
  );
  assert.equal(JSON.parse(result.stdout).lifecycleVersion, 2);
  const validation = await exec(
    "claude",
    ["plugin", "validate", built.pluginRoot],
    { timeout: 15000 },
  );
  assert.match(validation.stdout + validation.stderr, /valid|passed/i);
});
