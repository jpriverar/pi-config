import { loadWorkManagementConfig } from "../work-management/config.js";
import { createBeadsClient, type BeadsExec } from "../beads.js";
import { createCatalogStore } from "../work-catalog/store.js";
import { createWorkManagementSync } from "../work-management/sync.js";
import { prepareDatadogOperation } from "../work-management/datadog.js";
import { observeDatadogOperation } from "../work-management/recovery.js";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createLifecycleStore } from "../task-lifecycle/beads-store.js";
import { loadLifecycleConfig } from "../task-lifecycle/config.js";
import { TaskLifecycleService } from "../task-lifecycle/service.js";
import type { LockOwner } from "../task-lifecycle/types.js";
import { runBoundedCommand } from "./commands.js";
import { daemonEnvironment, type DaemonConfig } from "./config.js";
import { createDaemonCheckAdapters } from "./github.js";
import { createReconciler, type Reconciler } from "./queue.js";

export async function createDaemonRuntime(
  config: DaemonConfig,
  owner: LockOwner,
): Promise<Reconciler> {
  const shutdown = new AbortController();
  const policy = loadLifecycleConfig(config.lifecycleConfigPath);
  const env = daemonEnvironment(config);
  const commandOptions = {
    env,
    signal: shutdown.signal,
    timeoutMs: config.limits.commandTimeoutMs,
    maxOutputBytes: config.limits.maxOutputBytes,
  };
  const operationLock = {
    now: Date.now,
    sleep: async (ms: number) => {
      await sleep(ms, undefined, { signal: shutdown.signal });
    },
    isPidAlive: (pid: number): "live" | "dead" | "ambiguous" => {
      try {
        process.kill(pid, 0);
        return "live";
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ESRCH"
          ? "dead"
          : code === "EPERM"
            ? "live"
            : "ambiguous";
      }
    },
    hostname: owner.host,
    timeoutMs: 5000,
  };
  const execBeads: BeadsExec = async (command, args, options) => {
    if (command !== "bd") throw new Error("unsupported lifecycle command");
    return runBoundedCommand(config.executables.bd, args, {
      ...commandOptions,
      env: { ...env, ...options?.env },
    });
  };
  const catalog = createCatalogStore(
    createBeadsClient(execBeads, { env: { BEADS_DIR: config.store } }),
  );
  const store = createLifecycleStore(execBeads, {
    store: config.store,
    lifecycleWriteVersion: policy.lifecycleWriteVersion,
    lockDependencies: operationLock,
    readWorkManagementConfig: () => loadWorkManagementConfig(config.store),
    readCatalog: () => catalog.read(),
  });
  const service = new TaskLifecycleService({
    store,
    now: Date.now,
    uuid: randomUUID,
    lifecycleWriteVersion: policy.lifecycleWriteVersion,
    executionTimeoutMs: policy.executionTimeoutMs,
    activityWriteIntervalMs: policy.activityWriteIntervalMs,
    prPollIntervalMs: policy.prPollIntervalMs,
    maxBackoffMs: policy.maxBackoffMs,
  });
  return createReconciler({
    store,
    service,
    adapters: createDaemonCheckAdapters(config),
    owner,
    config,
    now: Date.now,
    abortLocalCommands: () => shutdown.abort(),
    lifecycleWriteVersion: policy.lifecycleWriteVersion,
    workManagement: createWorkManagementSync({
      // Known delivery receipts must drain after lifecycle cancellation, within the existing deadlines.
      store: createLifecycleStore(
        async (command, args, options) => {
          if (command !== "bd")
            throw new Error("unsupported lifecycle command");
          return runBoundedCommand(config.executables.bd, args, {
            ...commandOptions,
            env: { ...env, ...options?.env },
            signal: undefined,
          });
        },
        {
          store: config.store,
          lifecycleWriteVersion: policy.lifecycleWriteVersion,
          lockDependencies: {
            ...operationLock,
            sleep: (ms: number) => sleep(ms),
          },
        },
      ),
      owner,
      now: Date.now,
      readConfig: () => loadWorkManagementConfig(config.store),
      retryBaseMs: config.limits.localFailureBaseMs,
      retryMaxMs: config.limits.localFailureMaxMs,
      prepare: (request, signal) => {
        const integration = loadWorkManagementConfig(config.store);
        if (!integration)
          return Promise.resolve({
            kind: "rejected",
            code: "configuration_unavailable",
          });
        return prepareDatadogOperation(
          request,
          {
            ddAuthPath: integration.ddAuthPath,
            curlPath: integration.curlPath,
            env,
            timeoutMs: config.limits.commandTimeoutMs,
            maxOutputBytes: config.limits.maxOutputBytes,
          },
          signal,
        );
      },
      observe: (request, signal) => {
        const integration = loadWorkManagementConfig(config.store);
        if (!integration)
          return Promise.resolve({
            kind: "attention",
            code: "configuration_unavailable",
          });
        return observeDatadogOperation(
          request,
          {
            ddAuthPath: integration.ddAuthPath,
            curlPath: integration.curlPath,
            env,
            timeoutMs: config.limits.commandTimeoutMs,
            maxOutputBytes: config.limits.maxOutputBytes,
          },
          signal,
        );
      },
    }),
  });
}
