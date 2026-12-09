import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createClaudeRuntime } from "./runtime.js";

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "claude-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, "store");
  await mkdir(store);
  const lifecycleConfigPath = join(root, "lifecycle.json");
  const policy = {
    version: 1,
    lifecycleWriteVersion: 2,
    executionTimeoutMs: 60000,
    activityWriteIntervalMs: 1000,
    sessionReconcileLimit: 10,
    sessionPrCheckLimit: 5,
    prPollIntervalMs: 1000,
    maxBackoffMs: 60000,
    warningErrorCount: 3,
  };
  await writeFile(lifecycleConfigPath, JSON.stringify(policy));
  const config = {
    version: 1,
    store,
    lifecycleConfigPath,
    stateDirectory: join(root, "state"),
  };
  const path = join(root, "config.json");
  await writeFile(path, JSON.stringify(config));
  return { root, path, config, policy };
}

test("runtime uses the explicit v2 policy and canonical store without modifying config", async (t) => {
  const f = await setup(t);
  const alias = join(f.root, "alias");
  await symlink(f.config.store, alias);
  await writeFile(f.path, JSON.stringify({ ...f.config, store: alias }));
  const before = await readFile(f.path, "utf8");
  const runtime = await createClaudeRuntime(f.path);
  assert.equal(runtime.operations.lifecycleVersion, 2);
  assert.equal(runtime.storePath, await realpath(f.config.store));
  assert.match(runtime.policyHash, /^[a-f0-9]{64}$/);
  assert.equal(await readFile(f.path, "utf8"), before);
});

test("a legacy poolConfigPath in an existing config is accepted and ignored", async (t) => {
  const f = await setup(t);
  await writeFile(
    f.path,
    JSON.stringify({ ...f.config, poolConfigPath: join(f.root, "gone.json") }),
  );
  const runtime = await createClaudeRuntime(f.path);
  assert.equal(runtime.operations.lifecycleVersion, 2);
  assert.equal("worktrees" in runtime.operations, false);
});

test("a policy change creates a different binding instead of silently using v1 defaults", async (t) => {
  const f = await setup(t);
  const before = await createClaudeRuntime(f.path);
  await writeFile(
    f.config.lifecycleConfigPath,
    JSON.stringify({ ...f.policy, lifecycleWriteVersion: 1 }),
  );
  const after = await createClaudeRuntime(f.path);
  assert.equal(after.operations.lifecycleVersion, 1);
  assert.notEqual(after.policyHash, before.policyHash);
});

test("missing explicit lifecycle policy is refused rather than inferred from cwd", async (t) => {
  const f = await setup(t);
  const { lifecycleConfigPath: _, ...incomplete } = f.config;
  await writeFile(f.path, JSON.stringify(incomplete));
  await assert.rejects(createClaudeRuntime(f.path), /lifecycleConfigPath/);
});

test("cancellation prevents starting a Beads command after a pending read", async (t) => {
  const f = await setup(t);
  const bin = join(f.root, "bin");
  const marker = join(f.root, "dispatched");
  await mkdir(bin);
  await writeFile(
    join(bin, "bd"),
    "#!/bin/sh\nprintf dispatched > " +
      JSON.stringify(marker) +
      "\nprintf '[]'\n",
    { mode: 0o700 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = bin + ":" + previousPath;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  const controller = new AbortController();
  const runtime = await createClaudeRuntime(f.path, controller.signal);
  controller.abort(new Error("cancelled before Beads dispatch"));
  await assert.rejects(runtime.operations.store.list(["open"]));
  await assert.rejects(stat(marker), { code: "ENOENT" });
});

test("task discovery accepts catalogs larger than 2 MiB without truncation", async (t) => {
  const f = await setup(t);
  const records = Array.from({ length: 120 }, (_, index) => ({
    id: "jp-large-" + index,
    title: "Catalog fixture " + index,
    status: "open",
    description: "Disposable large-response fixture",
    labels: [],
    dependencies: [],
    metadata: { padding: "x".repeat(24000) },
  }));
  const response = join(f.root, "response.json");
  await writeFile(response, JSON.stringify(records));
  const bin = join(f.root, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "bd"),
    "#!/bin/sh\nexec cat " + JSON.stringify(response) + "\n",
    { mode: 0o700 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = bin + ":" + previousPath;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  const runtime = await createClaudeRuntime(f.path);
  const listed = await runtime.operations.store.list(["open"]);
  assert.equal(listed.length, 120);
  assert.equal(listed[119].id, "jp-large-119");
  assert.equal(listed[119].metadata.padding, "x".repeat(24000));
});
