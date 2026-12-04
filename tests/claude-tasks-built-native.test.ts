import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { buildClaudeTasks } from "../scripts/build-claude-tasks.mjs";
import { NOW, state } from "../lib/task-lifecycle/v2-test-fixtures.js";

const exec = promisify(execFile);
const tool = "mcp__plugin_task-lifecycle_tasks__task_list";

test(
  "built plugin reads isolated tasks through real Claude with conversation ownership",
  {
    skip: process.env.CLAUDE_TASKS_BUILT_NATIVE_TEST !== "1",
    timeout: 100_000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "claude-built-native-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = join(root, ".beads");
    const env = {
      PATH: process.env.PATH!,
      HOME: process.env.HOME!,
      TMPDIR: process.env.TMPDIR!,
      BEADS_DIR: store,
      BD_BACKUP_ENABLED: "false",
    };
    await exec(
      "bd",
      ["init", "--init-if-missing", "--non-interactive", "--prefix", "zz"],
      { cwd: root, env, timeout: 20000 },
    );
    const sessionId = randomUUID();
    const marker = "Isolated native " + randomUUID();
    const lifecycle = state({
      phase: "active",
      owner: {
        sessionId: "claude:" + sessionId,
        claimedAt: NOW,
        lastActivityAt: NOW,
      },
    });
    const created = JSON.parse(
      (
        await exec(
          "bd",
          [
            "create",
            marker,
            "--status",
            "in_progress",
            "--metadata",
            JSON.stringify({ piLifecycle: lifecycle }),
            "--json",
          ],
          { cwd: root, env, timeout: 20000 },
        )
      ).stdout,
    );
    assert.equal(typeof created.id, "string");
    const show = async () =>
      JSON.parse(
        (
          await exec("bd", ["show", created.id, "--json"], {
            cwd: root,
            env,
            timeout: 10000,
          })
        ).stdout,
      );
    const before = await show();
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
    await mkdir(join(root, "claude-config"));
    const built = await buildClaudeTasks({ outdir: join(root, "marketplace") });
    const version = (
      await exec("claude", ["--version"], { timeout: 10000 })
    ).stdout.trim();
    const pending = exec(
      "claude",
      [
        "--print",
        "--verbose",
        "--output-format",
        "stream-json",
        "--debug-file",
        join(root, "claude-debug.log"),
        "--model",
        "sonnet",
        "--setting-sources",
        "",
        "--plugin-dir",
        built.pluginRoot,
        "--session-id",
        sessionId,
        "--permission-mode",
        "default",
        "--tools",
        "ToolSearch",
        "--allowedTools",
        tool,
        "ToolSearch",
        "--max-turns",
        "4",
        "--",
        "This is a bounded, read-only plugin test using disposable data. Call " +
          tool +
          " exactly once with invocationId=built-native and limit=10. Use ToolSearch only if needed to discover that tool. Repeat its entire JSON result verbatim. Do not create, claim, update, or release any task.",
      ],
      {
        cwd: root,
        env: {
          ...env,
          CLAUDE_TASKS_CONFIG: config,
          CLAUDE_CONFIG_DIR: join(root, "claude-config"),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_TELEMETRY: "1",
          DISABLE_ERROR_REPORTING: "1",
        },
        timeout: 60000,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    pending.child.stdin?.end();
    let stdout: string;
    try {
      ({ stdout } = await pending);
    } catch (error) {
      t.diagnostic(
        (
          await readFile(join(root, "claude-debug.log"), "utf8").catch(() => "")
        ).slice(-6000),
      );
      throw error;
    }
    const events = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const calls = events
      .filter((event) => event.type === "assistant")
      .flatMap((event) => event.message?.content ?? [])
      .filter((block) => block.type === "tool_use" && block.name === tool);
    const result = events.filter((event) => event.type === "result").pop();
    t.diagnostic(
      JSON.stringify(
        {
          version,
          sourceRevision: built.sourceRevision,
          sourceDirty: built.sourceDirty,
          bundleSha256: built.bundleSha256,
          calls,
          result,
        },
        null,
        2,
      ),
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].input, {
      invocationId: "built-native",
      limit: 10,
    });
    assert.equal(result?.is_error, false);
    assert.equal(result.session_id, sessionId);
    assert.ok(result.result.includes(created.id));
    assert.ok(result.result.includes(marker));
    assert.ok(result.result.includes("current_session"));
    assert.ok(!result.result.includes("unconfirmed"));
    assert.deepEqual(
      await show(),
      before,
      "the native run must leave the disposable task unchanged",
    );
  },
);
