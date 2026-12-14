import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, mkdir, lstat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { createBeadsClient, type BeadsExec } from "../beads.js";
import { createLifecycleStore } from "../task-lifecycle/beads-store.js";
import { loadLifecycleConfig } from "../task-lifecycle/config.js";
import { TaskLifecycleService } from "../task-lifecycle/service.js";
import { requestPiReconciliation } from "../task-reconciler/pi-client.js";
import { DEFAULT_DAEMON_LIMITS } from "../task-reconciler/config.js";
import { createCatalogStore } from "../work-catalog/store.js";
import { loadWorkManagementConfig } from "../work-management/config.js";
import type { InvocationIdentity } from "./invocation.js";
import { buildTaskContext } from "./context.js";
import { createSessionDisplay, displaySequence } from "./display.js";
import {
  createHerdrAppLabelSender,
  createHerdrMetadataSender,
  type MetadataSender,
} from "../../extensions/project-status/herdr-transport.js";
import {
  taskTokens,
  taskPaneLabel,
} from "../../extensions/project-status/herdr-values.js";
import { createCatalogService } from "../work-catalog/service.js";
import { readPrivateJson, writePrivateJson } from "../task-reconciler/files.js";
import { persistSessionWorkScope } from "../session-project.js";
import type { WorkScope } from "../work-catalog/model.js";

export interface ClaudeTaskConfig {
  version: 1;
  store: string;
  lifecycleConfigPath: string;
  stateDirectory: string;
}

export async function createClaudeRuntime(
  configPath: string,
  signal?: AbortSignal,
  displayTarget?: { key: string; send: MetadataSender },
) {
  const startedAt = displaySequence();
  signal?.throwIfAborted();
  const raw = await readFile(configPath, "utf8");
  if (Buffer.byteLength(raw) > 16 * 1024)
    throw new Error("Claude task config exceeds 16 KiB");
  const config = parseConfig(JSON.parse(raw));
  const storePath = await realpath(config.store);
  const policy = loadLifecycleConfig(config.lifecycleConfigPath);
  const policyHash = createHash("sha256")
    .update(await readFile(config.lifecycleConfigPath))
    .digest("hex");
  const exec: BeadsExec = async (command, args, options) => {
    if (signal?.aborted)
      return {
        code: 1,
        stdout: "",
        stderr: "Beads command not started: " + String(signal.reason),
      };
    if (command !== "bd")
      throw new Error(`unsupported lifecycle executable ${command}`);
    try {
      const result = await promisify(execFile)(command, [...args], {
        cwd: dirname(storePath),
        env: { ...process.env, ...options?.env, BEADS_DIR: storePath },
        signal,
        timeout: 30_000,
        // Discovery reads the full store before bounding the tool response.
        maxBuffer: DEFAULT_DAEMON_LIMITS.maxOutputBytes,
      });
      return { code: 0, ...result };
    } catch (error) {
      const failure = error as {
        code?: unknown;
        stdout?: string;
        stderr?: string;
        message?: string;
        killed?: boolean;
      };
      return {
        code: typeof failure.code === "number" ? failure.code : 1,
        stdout: failure.stdout ?? "",
        stderr: failure.killed
          ? "Beads command was interrupted; its result may be unknown. Do not retry a mutation automatically."
          : failure.stderr || failure.message || "Beads command failed",
      };
    }
  };
  const beads = createBeadsClient(exec, { env: { BEADS_DIR: storePath } });
  const catalog = createCatalogStore(beads);
  const store = createLifecycleStore(exec, {
    store: storePath,
    lifecycleWriteVersion: policy.lifecycleWriteVersion,
    readCatalog: () => catalog.read(),
    readWorkManagementConfig: () => loadWorkManagementConfig(storePath),
  });
  const serviceDependencies = {
    store,
    now: Date.now,
    uuid: randomUUID,
    lifecycleWriteVersion: policy.lifecycleWriteVersion,
    executionTimeoutMs: policy.executionTimeoutMs,
    activityWriteIntervalMs: policy.activityWriteIntervalMs,
    prPollIntervalMs: policy.prPollIntervalMs,
    maxBackoffMs: policy.maxBackoffMs,
  };
  const service = new TaskLifecycleService(serviceDependencies);
  const catalogService = createCatalogService({
    store: catalog,
    client: beads,
    storePath,
  });
  const scopePath = (sessionId: string) =>
    join(
      config.stateDirectory,
      "views",
      createHash("sha256")
        .update(storePath + "\0" + sessionId)
        .digest("hex") + ".json",
    );
  const readScope = async (sessionId: string): Promise<unknown[]> => {
    try {
      const value = await readPrivateJson(scopePath(sessionId));
      if (!Array.isArray(value)) throw new Error("invalid Claude browse scope");
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  const select = async (sessionId: string, scope: WorkScope) => {
    const entries: unknown[] = [];
    persistSessionWorkScope(
      {
        appendCustomEntry: (customType, data) =>
          entries.push({ type: "custom", customType, data }),
      },
      scope,
    );
    const directory = dirname(scopePath(sessionId));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (
      !info.isDirectory() ||
      (info.mode & 0o077) !== 0 ||
      info.uid !== process.getuid?.()
    )
      throw new Error("Claude browse state requires a private directory");
    await writePrivateJson(scopePath(sessionId), entries);
  };
  const send =
    displayTarget?.send ??
    createHerdrMetadataSender(process.env, undefined, {
      agent: "claude",
      source: "jp:claude-tasks",
      taskOnly: true,
    }) ??
    createHerdrAppLabelSender(process.env);
  const sequence = displaySequence;
  const display = send
    ? createSessionDisplay(
        config.stateDirectory,
        displayTarget?.key ??
          (process.env.HERDR_PANE_ID
            ? process.env.HERDR_SOCKET_PATH + "\0" + process.env.HERDR_PANE_ID
            : "hc\0" + process.env.HC_TERMINAL_ID),
        startedAt,
        send,
        signal,
      )
    : undefined;
  const refreshContext = async (
    identity: InvocationIdentity,
    { overview = true }: { overview?: boolean } = {},
  ): Promise<string> => {
    const observedAt = sequence();
    let snapshot;
    try {
      const [listed, currentCatalog] = await Promise.all([
        beads.listIssues("all"),
        catalog.read(),
      ]);
      if (!listed.ok) throw new Error(listed.error.message);
      snapshot = buildTaskContext(
        listed.value,
        currentCatalog,
        identity.sessionId,
        await readScope(identity.sessionId),
        overview,
      );
    } catch {
      snapshot = buildTaskContext(undefined, null, identity.sessionId);
    }
    if (identity.agentId === null && display)
      await display.publish(
        identity.sessionId,
        {
          ...taskTokens(snapshot.assignment),
          displayAgent: taskPaneLabel(snapshot.assignment, undefined),
          pi_model: null,
          pi_context_warning: null,
          pi_context_critical: null,
          pi_waiting: null,
        },
        observedAt,
      );
    return snapshot.text;
  };
  return {
    config,
    signal,
    beads,
    catalog,
    storePath,
    policyHash,
    refreshContext,
    activateDisplay: async (sessionId: string, restart: boolean) => {
      await display?.activate(sessionId, restart);
    },
    clearDisplay: async (sessionId: string) => {
      if (display)
        await display.publish(
          sessionId,
          {
            displayAgent: null,
            pi_task: null,
            pi_task_state: null,
            pi_task_phase: null,
            pi_task_status: null,
            pi_task_id: null,
            pi_task_expires_at: null,
            pi_project: null,
            pi_area: null,
            pi_model: null,
            pi_context_warning: null,
            pi_context_critical: null,
            pi_waiting: null,
          },
          sequence(),
          true,
        );
    },
    operations: {
      service,
      store,
      lifecycleVersion: policy.lifecycleWriteVersion ?? 1,
      now: Date.now,
      context: refreshContext,
      catalog: {
        service: catalogService,
        select,
        issues: async () => {
          const result = await beads.listIssues("all");
          if (!result.ok) throw new Error(result.error.message);
          return result.value;
        },
      },
      reconcile: (request: Parameters<typeof requestPiReconciliation>[0]) =>
        requestPiReconciliation(
          request,
          undefined,
          storePath,
          policy.lifecycleWriteVersion,
        ),
    },
  };
}

function parseConfig(value: unknown): ClaudeTaskConfig {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Claude task config must be an object");
  const config = value as Record<string, unknown>;
  if (config.version !== 1)
    throw new Error("Claude task config version must be 1");
  const paths = ["store", "lifecycleConfigPath", "stateDirectory"];
  for (const name of paths) {
    if (typeof config[name] !== "string" || !isAbsolute(config[name]))
      throw new Error(
        `Claude task config ${name} must be an explicit absolute path`,
      );
  }
  for (const name of Object.keys(config)) {
    // poolConfigPath is accepted and ignored so configs written before the pool was removed still load.
    if (
      name !== "version" &&
      name !== "poolConfigPath" &&
      !paths.includes(name)
    )
      throw new Error(`unknown Claude task config field ${name}`);
  }
  return config as unknown as ClaudeTaskConfig;
}
