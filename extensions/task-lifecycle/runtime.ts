import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  createBeadsClient,
  resolveBeadsDir,
  withBeadsEnvironment,
} from "../../lib/beads.js";
import { createCatalogStore } from "../../lib/work-catalog/store.js";
import { loadWorkManagementConfig } from "../../lib/work-management/config.js";
import { loadLifecycleConfig } from "../../lib/task-lifecycle/config.js";
import { createLifecycleStore } from "../../lib/task-lifecycle/beads-store.js";
import { createCheckAdapterRegistry } from "../../lib/task-lifecycle/checks.js";
import { TaskLifecycleService } from "../../lib/task-lifecycle/service.js";

export function loadTaskLifecyclePolicy() {
  return loadLifecycleConfig(
    fileURLToPath(new URL("./config.json", import.meta.url)),
  );
}

export function createTaskLifecycleRuntime(
  exec: Parameters<typeof withBeadsEnvironment>[0],
  config = loadTaskLifecyclePolicy(),
) {
  const storePath = resolveBeadsDir();
  const execBeads = withBeadsEnvironment(exec);
  const beads = createBeadsClient(execBeads, { env: { BEADS_DIR: storePath } });
  const catalog = createCatalogStore(beads);
  const store = createLifecycleStore(execBeads, {
    store: storePath,
    readWorkManagementConfig: () => loadWorkManagementConfig(storePath),
    readCatalog: () => catalog.read(),
    lifecycleWriteVersion: config.lifecycleWriteVersion,
  });
  const checkAdapters = createCheckAdapterRegistry({
    execGh: async (args) => exec("gh", [...args]),
    now: Date.now,
    prPollIntervalMs: config.prPollIntervalMs,
  });
  const service = new TaskLifecycleService({
    store,
    now: Date.now,
    uuid: randomUUID,
    executionTimeoutMs: config.executionTimeoutMs,
    activityWriteIntervalMs: config.activityWriteIntervalMs,
    prPollIntervalMs: config.prPollIntervalMs,
    maxBackoffMs: config.maxBackoffMs,
    checkAdapters,
    lifecycleWriteVersion: config.lifecycleWriteVersion,
  });
  return { config, storePath, beads, catalog, store, service };
}
