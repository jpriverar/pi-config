import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { handleHook } from "./hooks.js";
import { createClaudeRuntime } from "./runtime.js";
import { createTaskServer } from "./server.js";

async function main(): Promise<void> {
  const [command, flag, path, ...extra] = process.argv.slice(2);
  if (
    !["serve", "hook", "status"].includes(command) ||
    extra.length ||
    (flag !== undefined && (flag !== "--config" || !path))
  )
    throw new Error(
      "Usage: claude-tasks <serve|hook|status> [--config /absolute/config.json]",
    );
  const configPath =
    path ??
    process.env.CLAUDE_TASKS_CONFIG ??
    join(homedir(), ".config/claude-tasks/config.json");
  const runtime = await createClaudeRuntime(configPath);
  if (command === "serve") {
    await createTaskServer(runtime).connect(new StdioServerTransport());
    return;
  }
  if (command === "status") {
    process.stdout.write(
      JSON.stringify({
        store: runtime.storePath,
        lifecycleVersion: runtime.operations.lifecycleVersion,
        policyHash: runtime.policyHash,
      }) + "\n",
    );
    return;
  }
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 64 * 1024) throw new Error("task hook input exceeds 64 KiB");
    chunks.push(buffer);
  }
  const event: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  process.stdout.write(JSON.stringify(await handleHook(event, runtime)) + "\n");
}

void main().catch((error: unknown) => {
  const message = String(error).slice(0, 2000);
  if (process.argv[2] === "hook") {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: message,
        },
      }) + "\n",
    );
  } else {
    process.stderr.write(message + "\n");
    process.exitCode = 1;
  }
});
