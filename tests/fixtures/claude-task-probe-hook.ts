import { appendFile } from "node:fs/promises";
import { createReceiptStore } from "../../lib/claude-tasks/receipts.js";

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
await appendFile(
  process.env.PROBE_TRACE!,
  JSON.stringify({ kind: "hook", event }) + "\n",
);
if (event.tool_name !== "mcp__plugin_task-lifecycle-probe_tasks__probe")
  process.exit(2);
if (process.env.PROBE_DENY === "1") {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "isolated probe denial",
      },
    }),
  );
} else {
  const receipts = createReceiptStore({
    directory: process.env.PROBE_RECEIPTS!,
  });
  await receipts.issue(
    {
      requestId: event.tool_input.requestId,
      toolName: "probe",
      args: event.tool_input,
      store: process.env.PROBE_STORE!,
      policyHash: "a".repeat(64),
    },
    {
      sessionId: "claude:" + event.session_id,
      agentId: event.agent_id ?? null,
      toolUseId: event.tool_use_id,
    },
  );
}
