import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createClaudeRuntime } from "../lib/claude-tasks/runtime.js";
import { catalogFixture, P } from "../lib/work-catalog/test-fixtures.js";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const exec = promisify(execFile);

test(
  "real stdio adapter lists, claims and updates an isolated Beads task",
  {
    skip: process.env.CLAUDE_TASKS_REAL_BEADS_TEST !== "1",
    timeout: 90_000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "claude-task-store "));
    const store = join(root, ".beads");
    const { HERDR_ENV: _herdr, ...baseEnvironment } = process.env;
    const env = {
      ...baseEnvironment,
      BEADS_DIR: store,
      BD_BACKUP_ENABLED: "false",
    };
    let client: Client | undefined;
    t.after(async () => {
      await client?.close();
      await rm(root, { recursive: true, force: true });
    });
    await exec(
      "bd",
      ["init", "--init-if-missing", "--non-interactive", "--prefix", "zz"],
      { cwd: root, env, timeout: 20_000 },
    );
    const lifecycleConfigPath = join(root, "lifecycle.json");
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
    const repositoryRoot = join(root, "repositories");
    const repository = join(repositoryRoot, "repo");
    await mkdir(repository, { recursive: true });
    await exec("git", ["init", "-b", "main"], {
      cwd: repository,
      env,
      timeout: 10_000,
    });
    await exec(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "fixture",
      ],
      { cwd: repository, env, timeout: 20_000 },
    );
    const origin = join(root, "origin.git");
    await exec("git", ["init", "--bare", "-b", "main", origin], {
      cwd: root,
      env,
      timeout: 10_000,
    });
    await exec("git", ["remote", "add", "origin", origin], {
      cwd: repository,
      env,
      timeout: 10_000,
    });
    await exec("git", ["push", "-u", "origin", "main"], {
      cwd: repository,
      env,
      timeout: 20_000,
    });
    const poolConfigPath = join(root, "pool.json");
    await writeFile(
      poolConfigPath,
      JSON.stringify({
        version: 2,
        root: join(root, "pool"),
        repositoryRoot,
        defaultCapacity: 3,
        exclude: [],
        repositories: [],
      }),
    );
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
    await writeFile(
      join(store, "pi-work-management.json"),
      JSON.stringify({
        version: 2,
        routingMode: "catalog",
        ddAuthPath: "/nonexistent/isolated-dd-auth",
        curlPath: "/nonexistent/isolated-curl",
      }),
    );
    const runtime = await createClaudeRuntime(config);
    const catalog = catalogFixture();
    for (const area of Object.values(catalog.areas))
      area.publication = { mode: "local" };
    await runtime.catalog.write(catalog);
    const task = await runtime.operations.service.create(
      {
        title: "Isolated adapter proof",
        why: "Exercise the actual CLI and store",
        needsJp: false,
        projectId: P,
      },
      {
        sessionId: "claude:fixture",
        pid: process.pid,
        host: hostname(),
        started: Date.now(),
      },
    );
    const loader = join(repo, "node_modules/tsx/dist/loader.mjs");
    const entry = join(repo, "lib/claude-tasks/cli.ts");
    client = new Client({ name: "isolated-host", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--import", loader, entry, "serve", "--config", config],
        env,
      }),
    );
    let sequence = 0;
    async function call(name: string, input: Record<string, unknown>) {
      sequence += 1;
      const args = { invocationId: "integration-" + sequence, ...input };
      const event = {
        session_id: "integration-conversation",
        tool_use_id: "toolu_" + sequence,
        tool_name: "mcp__plugin_task-lifecycle_tasks__" + name,
        tool_input: args,
        mcp_server: { name: "plugin:task-lifecycle:tasks", source: "plugin" },
      };
      async function runHook(input: unknown) {
        const hook = exec(
          process.execPath,
          ["--import", loader, entry, "hook", "--config", config],
          { cwd: root, env, timeout: 30_000 },
        );
        hook.child.stdin?.end(JSON.stringify(input));
        return JSON.parse((await hook).stdout);
      }
      const decision = await runHook({
        ...event,
        hook_event_name: "PreToolUse",
      });
      assert.notEqual(
        decision.hookSpecificOutput?.permissionDecision,
        "deny",
        JSON.stringify(decision),
      );
      const prepared = await client!.callTool({ name, arguments: args });
      assert.notEqual(prepared.isError, true, JSON.stringify(prepared));
      const completed = await runHook({
        ...event,
        hook_event_name: "PostToolUse",
        tool_response: prepared.content,
      });
      const result = JSON.parse(
        completed.hookSpecificOutput.updatedToolOutput[0].text,
      );
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.result;
    }
    const projects = await call("work_catalog", { action: "list_projects" });
    assert.ok(
      projects.items.some((project: { id: string }) => project.id === P),
    );
    await call("work_catalog", {
      action: "select",
      scope: { kind: "project", projectId: P },
    });
    const listed = await call("task_list", { limit: 20 });
    assert.ok(listed.items.some((item: { id: string }) => item.id === task.id));
    await call("task_claim", { taskId: task.id });
    await call("task_update", {
      taskId: task.id,
      next_step: "Native stdio behavior verified",
    });
    const observed = await call("task_get", { taskId: task.id });
    assert.equal(
      observed.lifecycle.owner.sessionId,
      "claude:integration-conversation",
    );
    assert.equal(observed.metadata.next_step, "Native stdio behavior verified");
    const acquired = await call("worktree_acquire", {
      repository: "repo",
      branch: "jpriverar/isolated",
      startPoint: "main",
      operationId: "acquire-integration",
    });
    const resource = acquired.lifecycle.resources[0];
    assert.ok(resource.claimId);
    const replayed = await call("worktree_acquire", {
      repository: "repo",
      branch: "jpriverar/isolated",
      startPoint: "main",
      operationId: "acquire-integration",
    });
    assert.equal(replayed.lifecycle.resources[0].claimId, resource.claimId);
    const pool = await call("worktree_list", { repository: "repo" });
    assert.ok(
      pool.repositories[0].worktrees.some(
        (slot: { claimId: string }) => slot.claimId === resource.claimId,
      ),
    );
    await call("worktree_release", {
      repository: "repo",
      claimId: resource.claimId,
      operationId: "release-integration",
    });
    await call("worktree_release", {
      repository: "repo",
      claimId: resource.claimId,
      operationId: "release-integration",
    });
    await assert.rejects(stat(resource.path), { code: "ENOENT" });
    const context = await call("task_context", {});
    assert.match(context, /Native stdio behavior verified/);
  },
);
