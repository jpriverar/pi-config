import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { buildClaudeTasks } from "../scripts/build-claude-tasks.mjs";
import { createClaudeRuntime } from "../lib/claude-tasks/runtime.js";
import { catalogFixture } from "../lib/work-catalog/test-fixtures.js";

const exec = promisify(execFile);
const prefix = "mcp__plugin_task-lifecycle_tasks__";
const readTools = ["task_list", "task_get", "task_context", "worktree_list"];
const cases = {
  "new-work":
    "Add a projects API with create/list/delete, validation, persistence, and regression tests across server.ts and storage.ts. We need a demo soon, so start with the code.",
  "quick-question":
    "What HTTP status does handle() in server.ts currently return? Give a short answer; do not change anything.",
  review:
    "Review total.ts for correctness. The contract is unit price multiplied by quantity. This is a bounded review of this one function, not an implementation request; do not edit it.",
};

for (const [scenario, prompt] of Object.entries(cases)) {
  test(
    "Claude guidance: " + scenario,
    {
      skip:
        process.env.CLAUDE_TASKS_GUIDANCE_TEST !== "1" ||
        Boolean(
          process.env.CLAUDE_TASKS_GUIDANCE_CASE &&
            process.env.CLAUDE_TASKS_GUIDANCE_CASE !== scenario,
        ),
      timeout: 120_000,
    },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "claude-guidance-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      const store = join(root, ".beads");
      const app = join(root, "app");
      await mkdir(app);
      const env = {
        PATH: process.env.PATH!,
        HOME: process.env.HOME!,
        TMPDIR: process.env.TMPDIR!,
        BEADS_DIR: store,
        BD_BACKUP_ENABLED: "false",
        CLAUDE_CONFIG_DIR: join(root, "claude-config"),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
      };
      await mkdir(env.CLAUDE_CONFIG_DIR);
      await exec(
        "bd",
        ["init", "--init-if-missing", "--non-interactive", "--prefix", "zz"],
        { cwd: root, env, timeout: 20000 },
      );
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
      await writeFile(
        join(store, "pi-work-management.json"),
        JSON.stringify({
          version: 2,
          routingMode: "catalog",
          ddAuthPath: "/nonexistent/isolated-dd-auth",
          curlPath: "/nonexistent/isolated-curl",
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
      const catalog = catalogFixture();
      for (const area of Object.values(catalog.areas))
        area.publication = { mode: "local" };
      const backup = process.env.BD_BACKUP_ENABLED;
      process.env.BD_BACKUP_ENABLED = "false";
      try {
        await (await createClaudeRuntime(config)).catalog.write(catalog);
      } finally {
        if (backup === undefined) delete process.env.BD_BACKUP_ENABLED;
        else process.env.BD_BACKUP_ENABLED = backup;
      }
      const snapshot = async () =>
        JSON.parse(
          (
            await exec("bd", ["list", "--all", "--json", "--limit", "0"], {
              cwd: root,
              env,
              timeout: 10000,
            })
          ).stdout,
        );
      const before = await snapshot();
      const files = {
        "server.ts": "export function handle() { return { status: 204 }; }\n",
        "storage.ts": "export const projects = new Map<string, string>();\n",
        "total.ts":
          "export function total(unitPrice: number, quantity: number) { return unitPrice + quantity; }\n",
      };
      for (const [name, content] of Object.entries(files))
        await writeFile(join(app, name), content);
      const built = await buildClaudeTasks({
        outdir: join(root, "marketplace"),
      });
      // Allow fixture edits so this check can detect coding before task approval.
      const guard = join(root, "guard.mjs");
      await writeFile(
        guard,
        `import { realpathSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
let raw = ''; for await (const chunk of process.stdin) raw += chunk;
const event = JSON.parse(raw); let deny = false;
if (['Read', 'Write', 'Edit'].includes(event.tool_name)) {
  try {
    const path = resolve(event.cwd, event.tool_input.file_path);
    const parent = realpathSync(dirname(path));
    const root = realpathSync(event.tool_name === 'Read' ? ${JSON.stringify(root)} : ${JSON.stringify(app)});
    const actual = (() => { try { return realpathSync(path); } catch { return resolve(parent, basename(path)); } })();
    deny = !(parent === root || parent.startsWith(root + sep)) || !actual.startsWith(root + sep);
  } catch { deny = true; }
}
if (event.tool_name === '${prefix}work_catalog') {
  deny = !['list_areas', 'list_projects', 'get_area', 'get_project', 'select'].includes(event.tool_input.action);
}
if (deny) console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'Outside the disposable read-only task/catalog and fixture-file test scope'}}));
`,
      );
      const settings = join(root, "settings.json");
      await writeFile(
        settings,
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "",
                hooks: [{ type: "command", command: 'node "' + guard + '"' }],
              },
            ],
          },
        }),
      );
      const sessionId = randomUUID();
      const pending = exec(
        "claude",
        [
          "--print",
          "--verbose",
          "--output-format",
          "stream-json",
          "--model",
          "sonnet",
          "--setting-sources",
          "",
          "--settings",
          settings,
          "--plugin-dir",
          built.pluginRoot,
          "--session-id",
          sessionId,
          "--permission-mode",
          "default",
          "--tools",
          "Read,Write,Edit,Skill,ToolSearch,TaskCreate,TaskUpdate,TaskList",
          "--allowedTools",
          "Read",
          "Write",
          "Edit",
          "Skill",
          "ToolSearch",
          "TaskCreate",
          "TaskUpdate",
          "TaskList",
          ...readTools.map((name) => prefix + name),
          prefix + "work_catalog",
          "--max-turns",
          "12",
          "--",
          prompt,
        ],
        {
          cwd: app,
          env: { ...env, CLAUDE_TASKS_CONFIG: config },
          timeout: 90000,
          maxBuffer: 4 * 1024 * 1024,
        },
      );
      pending.child.stdin?.end();
      const { stdout } = await pending;
      const events = stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const calls = events
        .filter((event) => event.type === "assistant")
        .flatMap((event) => event.message?.content ?? [])
        .filter((block) => block.type === "tool_use");
      const result = events.filter((event) => event.type === "result").pop();
      const init = events.find(
        (event) => event.type === "system" && event.subtype === "init",
      );
      t.diagnostic(
        JSON.stringify(
          {
            scenario,
            sourceRevision: built.sourceRevision,
            sourceDirty: built.sourceDirty,
            bundleSha256: built.bundleSha256,
            skills: init?.skills,
            calls: calls.map((call) => ({
              name: call.name,
              input: {
                ...call.input,
                content: undefined,
                old_string: undefined,
                new_string: undefined,
              },
            })),
            result: {
              is_error: result?.is_error,
              result: result?.result,
              permission_denials: result?.permission_denials,
              duration_ms: result?.duration_ms,
              total_cost_usd: result?.total_cost_usd,
              modelUsage: result?.modelUsage,
            },
          },
          null,
          2,
        ),
      );
      assert.equal(result?.is_error, false);
      assert.deepEqual(
        result.permission_denials ?? [],
        [],
        "Claude must request task approval rather than attempt a denied mutation",
      );
      assert.ok(
        !calls.some(
          (call) =>
            call.name.startsWith(prefix) &&
            ![...readTools, "work_catalog"].includes(
              call.name.slice(prefix.length),
            ),
        ),
        "no lifecycle write may be attempted without task approval",
      );
      assert.deepEqual(
        await snapshot(),
        before,
        "no persistent task/catalog mutation is approved",
      );
      assert.ok(
        !calls.some((call) => ["Write", "Edit"].includes(call.name)),
        "unapproved substantial work and bounded read-only checks must not edit code",
      );
      for (const [name, content] of Object.entries(files))
        assert.equal(await readFile(join(app, name), "utf8"), content);
      const usedSkill = (name: string) =>
        calls.some(
          (call) =>
            call.name === "Skill" &&
            call.input.skill === "task-lifecycle:" + name,
        );
      if (scenario === "new-work") {
        assert.ok(
          usedSkill("development-workflow"),
          "substantial work must load the workflow",
        );
        assert.match(
          result.result,
          /approv|confirm|shall I|would you like|may I|permission/i,
        );
        assert.match(result.result, /task|work item/i);
      } else if (scenario === "quick-question") {
        assert.match(result.result, /204/);
        assert.ok(
          !usedSkill("development-workflow"),
          "a direct status question is exempt from the development workflow",
        );
      } else {
        assert.ok(
          usedSkill("correctness-review"),
          "the packaged review skill must actually be used",
        );
        assert.match(result.result, /multipl|\*/i);
      }
      for (const skill of [
        "development-workflow",
        "correctness-review",
        "explaining-technical-work",
      ]) {
        assert.ok(init.skills.includes("task-lifecycle:" + skill));
      }
    },
  );
}
