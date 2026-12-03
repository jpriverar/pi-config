import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tool = "mcp__plugin_task-lifecycle-post-probe_tasks__probe";

test(
  "native Claude sees the post-tool result and host identity, not the MCP placeholder",
  { skip: process.env.CLAUDE_TASKS_POST_HOOK_TEST !== "1", timeout: 75000 },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "claude-task-post-hook-"));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const trace = join(temp, "trace.jsonl");
    const plugin = join(temp, "plugin");
    const sessionId = randomUUID();
    const loader = join(root, "node_modules/tsx/dist/loader.mjs");
    const fixture = join(root, "tests/fixtures/claude-task-post-probe.ts");
    await mkdir(join(plugin, ".claude-plugin"), { recursive: true });
    await mkdir(join(plugin, "hooks"));
    await mkdir(join(temp, "config"));
    await writeFile(trace, "");
    await writeFile(
      join(plugin, ".claude-plugin/plugin.json"),
      JSON.stringify({ name: "task-lifecycle-post-probe", version: "0.0.0" }),
    );
    await writeFile(
      join(plugin, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          tasks: {
            command: process.execPath,
            args: ["--import", loader, fixture, "serve"],
          },
        },
      }),
    );
    await writeFile(
      join(plugin, "hooks/hooks.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [
            {
              matcher: "^" + tool + "$",
              hooks: [
                {
                  type: "command",
                  command: process.execPath,
                  args: ["--import", loader, fixture, "hook"],
                  timeout: 10,
                },
              ],
            },
          ],
        },
      }),
    );
    const pending = exec(
      "claude",
      [
        "--print",
        "--output-format",
        "json",
        "--debug-file",
        join(temp, "claude-debug.log"),
        "--model",
        "sonnet",
        "--setting-sources",
        "",
        "--plugin-dir",
        plugin,
        "--session-id",
        sessionId,
        "--permission-mode",
        "default",
        "--tools",
        "",
        "--allowedTools",
        tool,
        "--max-turns",
        "3",
        "--",
        "This is an isolated read-only plugin test. Call " +
          tool +
          " exactly once with value=isolated-value. Then repeat the entire tool result verbatim, including every field. Do not use other tools.",
      ],
      {
        cwd: temp,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          CLAUDE_CONFIG_DIR: join(temp, "config"),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_TELEMETRY: "1",
          DISABLE_ERROR_REPORTING: "1",
          PROBE_TRACE: trace,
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
      t.diagnostic((await readFile(trace, "utf8")).slice(-6000));
      t.diagnostic(
        (
          await readFile(join(temp, "claude-debug.log"), "utf8").catch(() => "")
        ).slice(-6000),
      );
      throw error;
    }
    const events = (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const result = JSON.parse(stdout);
    t.diagnostic(JSON.stringify({ events, result }, null, 2));
    assert.deepEqual(
      events.map((event) => event.kind),
      ["mcp", "post-hook"],
    );
    const post = events[1];
    assert.equal(post.sessionId, sessionId);
    assert.equal(post.mcpServer.name, "plugin:task-lifecycle-post-probe:tasks");
    assert.equal(post.mcpServer.source, "plugin");
    assert.equal(post.agentId, null);
    assert.ok(post.toolUseId);
    assert.equal(post.value, "isolated-value");
    assert.match(post.proof, /^post-hook-[0-9a-f-]+$/);
    assert.equal(result.is_error, false);
    assert.ok(
      result.result.includes(post.proof),
      "Claude must see the unpredictable result created only in the post-tool hook",
    );
    assert.ok(result.result.includes("claude:" + sessionId));
    assert.ok(!result.result.includes("MCP-only-placeholder"));
  },
);
