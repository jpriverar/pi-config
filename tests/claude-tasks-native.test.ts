import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tool = "mcp__plugin_task-lifecycle-probe_tasks__probe";
const gateway = process.env.CLAUDE_TASKS_GATEWAY_TEST === "1";

for (const scenario of ["bound", "denied", "missing-hook"] as const) {
  test(
    "native Claude identity bridge: " + scenario,
    {
      skip: gateway
        ? scenario !== "bound"
        : process.env.CLAUDE_TASKS_NATIVE_TEST !== "1",
      timeout: gateway ? 75000 : 45000,
    },
    async (t) => {
      const temp = await mkdtemp(join(tmpdir(), "claude-task-native-"));
      const trace = join(temp, "trace.jsonl");
      const sessionId = randomUUID();
      await writeFile(trace, "");
      const plugin = join(temp, "plugin");
      await mkdir(join(plugin, ".claude-plugin"), { recursive: true });
      await mkdir(join(plugin, "hooks"));
      await mkdir(join(temp, "config"));
      await writeFile(
        join(plugin, ".claude-plugin/plugin.json"),
        JSON.stringify({ name: "task-lifecycle-probe", version: "0.0.0" }),
      );
      const loader = join(root, "node_modules/tsx/dist/loader.mjs");
      await writeFile(
        join(plugin, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            tasks: {
              command: process.execPath,
              args: [
                "--import",
                loader,
                join(root, "tests/fixtures/claude-task-probe.ts"),
              ],
            },
          },
        }),
      );
      if (scenario !== "missing-hook")
        await writeFile(
          join(plugin, "hooks/hooks.json"),
          JSON.stringify({
            hooks: {
              PreToolUse: [
                {
                  matcher: "^" + tool + "$",
                  hooks: [
                    {
                      type: "command",
                      command: process.execPath,
                      args: [
                        "--import",
                        loader,
                        join(root, "tests/fixtures/claude-task-probe-hook.ts"),
                      ],
                      timeout: 10,
                    },
                  ],
                },
              ],
            },
          }),
        );
      const requests: Array<Record<string, any>> = [];
      const mock = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (request.url?.includes("count_tokens")) {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ input_tokens: 100 }));
          return;
        }
        if (!request.url?.startsWith("/v1/messages")) {
          response.statusCode = 404;
          response.end("{}");
          return;
        }
        requests.push(body);
        const used = body.messages?.some(
          (message: any) =>
            Array.isArray(message.content) &&
            message.content.some((item: any) => item.type === "tool_result"),
        );
        const block = used
          ? { type: "text", text: "Isolated identity probe complete." }
          : {
              type: "tool_use",
              id: "toolu_probe_call",
              name: tool,
              input: { requestId: "probe-request", value: "isolated-value" },
            };
        const message = {
          id: "msg_probe",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [block],
          stop_reason: used ? "end_turn" : "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 30 },
        };
        if (!body.stream) {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify(message));
          return;
        }
        response.setHeader("content-type", "text/event-stream");
        const emit = (event: string, data: unknown) =>
          response.write(
            "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n",
          );
        emit("message_start", {
          type: "message_start",
          message: {
            ...message,
            content: [],
            stop_reason: null,
            usage: { input_tokens: 100, output_tokens: 0 },
          },
        });
        emit("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: used
            ? { type: "text", text: "" }
            : { ...block, input: {} },
        });
        emit("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: used
            ? { type: "text_delta", text: block.text }
            : {
                type: "input_json_delta",
                partial_json: JSON.stringify(block.input),
              },
        });
        emit("content_block_stop", { type: "content_block_stop", index: 0 });
        emit("message_delta", {
          type: "message_delta",
          delta: { stop_reason: message.stop_reason, stop_sequence: null },
          usage: { output_tokens: 30 },
        });
        emit("message_stop", { type: "message_stop" });
        response.end();
      });
      await new Promise<void>((resolve) =>
        mock.listen(0, "127.0.0.1", resolve),
      );
      t.after(async () => {
        mock.closeAllConnections();
        await new Promise<void>((resolve) => mock.close(() => resolve()));
        await rm(temp, { recursive: true, force: true });
      });
      const address = mock.address();
      assert.ok(address && typeof address !== "string");
      const env = {
        PATH: process.env.PATH,
        HOME: gateway ? process.env.HOME : temp,
        TMPDIR: process.env.TMPDIR,
        CLAUDE_CONFIG_DIR: join(temp, "config"),
        ...(!gateway
          ? {
              ANTHROPIC_API_KEY: "isolated-test-key-not-a-credential",
              ANTHROPIC_BASE_URL: "http://127.0.0.1:" + address.port,
            }
          : {}),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        PROBE_RECEIPTS: join(temp, "receipts"),
        PROBE_TRACE: trace,
        PROBE_STORE: join(temp, "store"),
        PROBE_DENY: scenario === "denied" ? "1" : "0",
      };
      let output;
      try {
        const pending = exec(
          "claude",
          [
            "--print",
            "--output-format",
            "json",
            "--debug-file",
            join(temp, "claude-debug.log"),
            "--model",
            gateway ? "sonnet" : "claude-sonnet-4-5",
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
            "This is an isolated read-only integration test. Call " +
              tool +
              " exactly once with requestId=probe-request and value=isolated-value, then report the result. Do not use other tools or modify real tasks.",
          ],
          {
            cwd: temp,
            env,
            timeout: gateway ? 60000 : 30000,
            maxBuffer: 2 * 1024 * 1024,
          },
        );
        pending.child.stdin?.end();
        output = await pending;
      } catch (error) {
        const debug = await readFile(
          join(temp, "claude-debug.log"),
          "utf8",
        ).catch(() => "no debug log");
        throw new Error(
          "Native probe failed; model requests=" +
            requests.length +
            "; trace=" +
            (await readFile(trace, "utf8")) +
            "; debug=" +
            debug.slice(-10000) +
            "; " +
            String(error),
        );
      }
      const events = (await readFile(trace, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const hooks = events.filter((event) => event.kind === "hook");
      const executed = events.filter((event) => event.kind === "executed");
      const refused = events.filter((event) => event.kind === "refused");
      if (!gateway)
        assert.ok(
          requests.some((request) =>
            request.tools?.some((entry: any) => entry.name === tool),
          ),
          "probe tool discovered: " + output.stdout,
        );
      if (scenario === "bound") {
        assert.equal(hooks.length, 1, JSON.stringify(events));
        assert.equal(hooks[0].event.session_id, sessionId);
        assert.equal(hooks[0].event.mcp_server.source, "plugin");
        assert.equal(executed.length, 1, JSON.stringify(events));
        assert.equal(executed[0].binding.sessionId, "claude:" + sessionId);
        assert.deepEqual(executed[0].args, {
          requestId: "probe-request",
          value: "isolated-value",
        });
      } else {
        assert.equal(executed.length, 0, JSON.stringify(events));
        if (scenario === "denied") assert.equal(hooks.length, 1);
        else
          assert.match(refused[0]?.error ?? "", /missing invocation receipt/);
      }
      if (!gateway)
        assert.ok(requests.length >= 2, "tool result was returned to Claude");
      else
        assert.equal(JSON.parse(output.stdout).is_error, false, output.stdout);
    },
  );
}
