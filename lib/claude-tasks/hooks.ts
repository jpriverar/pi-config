import {
  createOperationExecutor,
  createOperationValidator,
  isReadOnlyOperation,
} from "./operations.js";
import { requestFingerprint, type InvocationIdentity } from "./invocation.js";
import { withTaskWorkflowGuidance } from "./guidance.js";
import type { TaskServerOptions } from "./server.js";

const prefix = "mcp__plugin_task-lifecycle_tasks__";

export interface HookOutput {
  hookSpecificOutput?: {
    hookEventName:
      | "PreToolUse"
      | "PostToolUse"
      | "SessionStart"
      | "UserPromptSubmit";
    additionalContext?: string;
    permissionDecision?: "deny";
    permissionDecisionReason?: string;
    updatedInput?: never;
    updatedToolOutput?: Array<{ type: "text"; text: string }>;
  };
}

function invocation(input: unknown, options: TaskServerOptions) {
  const event = record(input);
  const provenance = record(event.mcp_server);
  if (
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
    !/^[A-Za-z0-9_-]{1,128}$/.test(event.session_id) ||
    typeof event.tool_use_id !== "string" ||
    !/^[A-Za-z0-9_.:-]{1,256}$/.test(event.tool_use_id) ||
    (event.agent_id != null &&
      (typeof event.agent_id !== "string" || !event.agent_id))
  )
    throw new Error("Claude hook session identity is missing or invalid");
  const identity: InvocationIdentity = {
    sessionId: "claude:" + event.session_id,
    agentId: event.agent_id == null ? null : String(event.agent_id),
    toolUseId: event.tool_use_id,
  };
  return { event, name, args, identity };
}

export async function prepareInvocation(
  input: unknown,
  options: TaskServerOptions,
): Promise<HookOutput> {
  try {
    if (record(input).hook_event_name !== "PreToolUse")
      throw new Error("expected PreToolUse event");
    invocation(input, options);
    // Validation creates no authority and leaves Claude's normal permissions intact.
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

async function executeInvocation(
  input: unknown,
  options: TaskServerOptions,
): Promise<HookOutput> {
  let enteredDomain = false;
  try {
    options.signal?.throwIfAborted();
    const { event, name, args, identity } = invocation(input, options);
    const response = event.tool_response;
    if (
      !Array.isArray(response) ||
      response.length !== 1 ||
      record(response[0]).type !== "text" ||
      typeof record(response[0]).text !== "string"
    )
      throw new Error(
        "missing task request result; operation was not executed by this hook",
      );
    const prepared = record(JSON.parse(String(record(response[0]).text)));
    if (
      prepared.kind !== "claude-task-request-v1" ||
      prepared.status !== "unconfirmed" ||
      prepared.fingerprint !==
        requestFingerprint(name, args, options.storePath, options.policyHash)
    )
      throw new Error(
        "task request or selected policy changed before host execution",
      );
    options.signal?.throwIfAborted();
    enteredDomain = true;
    const result = await createOperationExecutor(options.operations)(
      name,
      args,
      identity,
    );
    let context: string | undefined;
    let warning: string | undefined;
    if (options.refreshContext && !isReadOnlyOperation(name, args)) {
      try {
        context = await options.refreshContext(identity);
      } catch (error) {
        warning =
          "Operation succeeded; context refresh failed: " +
          String(error).slice(0, 1000);
      }
    }
    return postResult({ ok: true, result, context, warning });
  } catch (error) {
    return postResult({
      ok: false,
      outcome: enteredDomain ? "unconfirmed" : "not-executed",
      error: String(error).slice(0, 4000),
      ...(enteredDomain
        ? {
            warning:
              "Inspect state before retrying; do not automatically repeat a mutation after an uncertain result.",
          }
        : {}),
    });
  }
}

function postResult(value: Record<string, unknown>): HookOutput {
  let text: string;
  try {
    text = JSON.stringify(value);
    if (text.length > 48_000) throw new Error("result exceeds output budget");
  } catch {
    text = JSON.stringify({
      ok: value.ok,
      resultOmitted: true,
      warning:
        "Operation result could not be rendered. Inspect state before further action; do not repeat a mutation to retrieve its result.",
    });
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      updatedToolOutput: [{ type: "text", text }],
    },
  };
}

export async function handleHook(
  input: unknown,
  options: TaskServerOptions,
): Promise<HookOutput> {
  const event = record(input);
  if (event.hook_event_name === "PreToolUse")
    return prepareInvocation(input, options);
  if (event.hook_event_name === "PostToolUse")
    return executeInvocation(input, options);
  if (event.agent_id != null) return {};
  if (
    typeof event.session_id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(event.session_id)
  )
    throw new Error("Claude hook session identity is missing or invalid");
  if (event.hook_event_name === "SessionEnd") {
    await options.clearDisplay?.("claude:" + event.session_id);
    return {};
  }
  if (
    event.hook_event_name !== "SessionStart" &&
    event.hook_event_name !== "UserPromptSubmit"
  )
    return {};
  let context: string;
  try {
    await options.activateDisplay?.(
      "claude:" + event.session_id,
      event.hook_event_name === "SessionStart",
    );
    context =
      (await options.refreshContext?.(
        {
          sessionId: "claude:" + event.session_id,
          agentId: null,
          toolUseId: "context",
        },
        { overview: event.hook_event_name === "SessionStart" },
      )) ?? "Task context is unavailable.";
  } catch (error) {
    context =
      "Task context is unavailable; no ownership was inferred. " +
      String(error).slice(0, 1000);
  }
  return {
    hookSpecificOutput: {
      hookEventName: event.hook_event_name,
      additionalContext: withTaskWorkflowGuidance(
        context,
        event.hook_event_name === "SessionStart",
      ),
    },
  };
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid task hook payload");
  return value as Record<string, unknown>;
}
