import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { handleHook } from "./hooks.js";
import { withTaskWorkflowGuidance } from "./guidance.js";
import { createClaudeRuntime } from "./runtime.js";
import { createTaskServer } from "./server.js";

let event: Record<string, unknown> | undefined;
const cancellation = new AbortController();
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.once(signal, () => {
    cancellation.abort(new Error("Claude task operation interrupted"));
    // No continuation may start a write after host cancellation. The MCP result stays unconfirmed.
    process.exit(code);
  });
}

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
  if (command === "hook") {
    let bytes = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > 64 * 1024) throw new Error("task hook input exceeds 64 KiB");
      chunks.push(buffer);
    }
    const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new Error("invalid task hook payload");
    event = input as Record<string, unknown>;
  }
  const configPath =
    path ??
    process.env.CLAUDE_TASKS_CONFIG ??
    join(homedir(), ".config/claude-tasks/config.json");
  const runtime = await createClaudeRuntime(configPath, cancellation.signal);
  if (command === "serve") {
    await createTaskServer(runtime).connect(new StdioServerTransport());
  } else if (command === "status") {
    process.stdout.write(
      JSON.stringify({
        store: runtime.storePath,
        lifecycleVersion: runtime.operations.lifecycleVersion,
        policyHash: runtime.policyHash,
      }) + "\n",
    );
  } else {
    process.stdout.write(
      JSON.stringify(await handleHook(event, runtime)) + "\n",
    );
  }
}

void main().catch((error: unknown) => {
  const message = String(error).slice(0, 2000);
  if (event?.hook_event_name === "PreToolUse") {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: message,
        },
      }) + "\n",
    );
  } else if (event?.hook_event_name === "PostToolUse") {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          updatedToolOutput: [
            {
              type: "text",
              text: JSON.stringify({
                ok: false,
                outcome: "not-executed",
                error: message,
              }),
            },
          ],
        },
      }) + "\n",
    );
  } else if (
    event?.agent_id == null &&
    (event?.hook_event_name === "SessionStart" ||
      event?.hook_event_name === "UserPromptSubmit")
  ) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: event.hook_event_name,
          additionalContext: withTaskWorkflowGuidance(
            "Task context is unavailable; no ownership was inferred. " +
              message,
            event.hook_event_name === "SessionStart",
          ),
        },
      }) + "\n",
    );
  } else {
    process.stderr.write(message + "\n");
    process.exitCode = 1;
  }
});
