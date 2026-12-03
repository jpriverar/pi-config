import { createOperationValidator, isReadOnlyOperation } from "./operations.js";
import type { TaskServerOptions } from "./server.js";

const prefix = "mcp__plugin_task-lifecycle_tasks__";

export interface HookOutput {
  hookSpecificOutput?: {
    hookEventName: "PreToolUse" | "SessionStart" | "UserPromptSubmit";
    additionalContext?: string;
    permissionDecision?: "deny";
    permissionDecisionReason?: string;
    updatedInput?: never;
  };
}

export async function prepareInvocation(
  input: unknown,
  options: TaskServerOptions,
): Promise<HookOutput> {
  try {
    const event = record(input);
    const provenance = record(event.mcp_server);
    if (
      event.hook_event_name !== "PreToolUse" ||
      provenance.name !== "plugin:task-lifecycle:tasks" ||
      provenance.source !== "plugin" ||
      typeof event.tool_name !== "string" ||
      !event.tool_name.startsWith(prefix)
    )
      throw new Error("unrecognized task server provenance");
    const name = event.tool_name.slice(prefix.length);
    const args = createOperationValidator(options.operations.lifecycleVersion)(
      name,
      event.tool_input,
    );
    if (event.agent_id != null && !isReadOnlyOperation(name, args))
      throw new Error(
        "task mutations require the main conversation, not a subagent",
      );
    if (
      typeof event.session_id !== "string" ||
      typeof event.tool_use_id !== "string"
    )
      throw new Error("Claude hook session identity is missing");
    await options.receipts.issue(
      {
        requestId: args.invocationId,
        toolName: name,
        args,
        store: options.storePath,
        policyHash: options.policyHash,
      },
      {
        sessionId: "claude:" + event.session_id,
        agentId: event.agent_id == null ? null : String(event.agent_id),
        toolUseId: event.tool_use_id,
      },
    );
    // Leaving permissionDecision unset preserves Claude's normal permission checks.
    return { hookSpecificOutput: { hookEventName: "PreToolUse" } };
  } catch (error) {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "Task invocation refused: " + String(error).slice(0, 2000),
      },
    };
  }
}

export async function handleHook(
  input: unknown,
  options: TaskServerOptions,
): Promise<HookOutput> {
  const event = record(input);
  if (event.hook_event_name === "PreToolUse")
    return prepareInvocation(input, options);
  if (event.agent_id != null) return {};
  if (
    typeof event.session_id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(event.session_id)
  )
    throw new Error("Claude hook session identity is missing or invalid");
  if (event.hook_event_name === "SessionEnd") {
    await options.clearDisplay?.();
    return {};
  }
  if (
    event.hook_event_name !== "SessionStart" &&
    event.hook_event_name !== "UserPromptSubmit"
  )
    return {};
  let context: string;
  try {
    context =
      (await options.refreshContext?.({
        sessionId: "claude:" + event.session_id,
        agentId: null,
        toolUseId: "context",
      })) ?? "Task context is unavailable.";
  } catch (error) {
    context =
      "Task context is unavailable; no ownership was inferred. " +
      String(error).slice(0, 1000);
  }
  return {
    hookSpecificOutput: {
      hookEventName: event.hook_event_name,
      additionalContext: context,
    },
  };
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid task hook payload");
  return value as Record<string, unknown>;
}
