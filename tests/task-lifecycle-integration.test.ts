import { createWorkManagementSync } from "../lib/work-management/sync.js";
import type {
  DatadogOperationRequest,
  DatadogOutcome,
} from "../lib/work-management/datadog.js";
import { target as workManagementTarget } from "../lib/work-management/test-fixtures.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { createLifecycleStore } from "../lib/task-lifecycle/beads-store.js";
import { createCheckAdapterRegistry } from "../lib/task-lifecycle/checks.js";
import { TaskLifecycleService } from "../lib/task-lifecycle/service.js";
import {
  classifyMigrationCandidates,
  formatMigrationReport,
} from "../scripts/report-lifecycle-migration.mjs";
import type {
  LifecycleCheck,
  LifecycleIssue,
  LockOwner,
} from "../lib/task-lifecycle/types.js";

const execFileAsync = promisify(execFile);
const baseEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => key !== "BEADS_DIR" && key !== "BEADS_DB",
  ),
);

async function run(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(command, args, {
      cwd,
      env: baseEnvironment,
      encoding: "utf8",
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failed = error as {
      code?: number;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    return {
      code: typeof failed.code === "number" ? failed.code : 1,
      stdout: failed.stdout ?? "",
      stderr: failed.stderr || failed.message || "",
    };
  }
}

async function mustRun(command: string, args: string[], cwd: string) {
  const result = await run(command, args, cwd);
  assert.equal(
    result.code,
    0,
    `${command} ${args.join(" ")} exited ${result.code}\n${result.stderr || result.stdout}`,
  );
  return result.stdout.trim();
}

function pendingCheck(
  id: string,
  kind: LifecycleCheck["kind"],
  now: string,
  options: {
    targets?: string[];
    predicate?: Record<string, unknown>;
    onSatisfied?: "close" | "actionable";
  } = {},
): LifecycleCheck {
  return {
    id,
    kind,
    targetArtifactIds: options.targets ?? [],
    predicate: options.predicate ?? {},
    onSatisfied: options.onSatisfied ?? "actionable",
    wakeOn: ["action_required"],
    state: "pending",
    createdAt: now,
    lastCheckedAt: null,
    nextCheckAt: now,
    lastObservation: null,
    errorCount: 0,
  };
}

function transitionCount(issue: LifecycleIssue, type: string): number {
  return (
    issue.lifecycle?.transitionHistory.filter(
      (transition) => transition.type === type,
    ).length ?? 0
  );
}

test("real Beads adapters preserve lifecycle contracts", async () => {
  const prefix = join(tmpdir(), "pi-task-lifecycle-integration-");
  const root = await mkdtemp(prefix);
  const storePath = join(root, ".beads");
  let now = Date.parse("2026-09-17T10:00:00.000Z");
  let uuidSequence = 0;
  const nextUuid = () =>
    `00000000-0000-4000-8000-${String(++uuidSequence).padStart(12, "0")}`;
  const owner: LockOwner = {
    pid: process.pid,
    sessionId: "integration-session",
    host: "integration-host",
    started: now,
  };
  const pullStates = new Map<string, boolean>();

  try {
    await mustRun(
      "bd",
      ["init", "--init-if-missing", "--non-interactive", "--prefix", "zz"],
      root,
    );

    const store = createLifecycleStore(
      (command, args) => run(command, [...args], root),
      {
        store: storePath,
        readWorkManagementConfig: () => ({
          version: 1,
          ddAuthPath: "/bin/dd-auth",
          curlPath: "/usr/bin/curl",
          workstreams: { linked: workManagementTarget },
        }),
      },
    );
    const adapters = createCheckAdapterRegistry({
      now: () => now,
      prPollIntervalMs: 60_000,
      execGh: async (args) => {
        const merged = pullStates.get(args[2]);
        if (merged === undefined)
          return { code: 1, stdout: "", stderr: "unknown fixture PR" };
        return {
          code: 0,
          stdout: JSON.stringify({
            state: merged ? "MERGED" : "OPEN",
            reviewDecision: "APPROVED",
            mergeStateStatus: "CLEAN",
            mergedAt: merged ? new Date(now).toISOString() : null,
          }),
          stderr: "",
        };
      },
    });
    const service = new TaskLifecycleService({
      store,
      now: () => now,
      uuid: nextUuid,
      executionTimeoutMs: 10 * 60_000,
      activityWriteIntervalMs: 60_000,
      prPollIntervalMs: 60_000,
      maxBackoffMs: 10 * 60_000,
      checkAdapters: adapters,
    });
    const createTask = async (title: string): Promise<string> => {
      const raw = await mustRun(
        "bd",
        ["create", title, "--json", "--db", storePath],
        root,
      );
      const decoded = JSON.parse(raw) as { id: string } | Array<{ id: string }>;
      return Array.isArray(decoded) ? decoded[0].id : decoded.id;
    };

    const linked = await service.create(
      {
        title: "Linked task",
        why: "native journal",
        workstream: "linked",
        needsJp: false,
      },
      owner,
    );
    assert.ok(linked.metadata.piWorkManagement);
    await service.claim(linked.id, owner, "claim-linked");
    await service.log(linked.id, "same progress", owner);
    await service.log(linked.id, "same progress", owner);
    const journal = await store.comments(linked.id);
    assert.equal(journal.length, 2);
    assert.notEqual(journal[0].id, journal[1].id);
    assert.equal(journal[0].text, "same progress\n\n[pi-task-log:v1]");
    assert.deepEqual(await store.comments(linked.id), journal);
    const deliveries: DatadogOperationRequest[] = [];
    const syncDependencies = {
      store,
      owner,
      now: () => now,
      retryBaseMs: 1000,
      retryMaxMs: 60_000,
      readConfig: () => ({
        version: 1 as const,
        ddAuthPath: "/bin/dd-auth",
        curlPath: "/usr/bin/curl",
        workstreams: {},
      }),
      observe: async () => {
        assert.fail("confirmed deliveries must not require recovery");
      },
      prepare: async (request: DatadogOperationRequest) => ({
        kind: "ready" as const,
        send: async (): Promise<DatadogOutcome> => {
          deliveries.push(request);
          return request.operation.kind === "create"
            ? {
                kind: "success",
                remote: {
                  id: "case-native",
                  url: "https://app.datadoghq.com/cases/case-native",
                },
              }
            : { kind: "success" };
        },
      }),
    };
    const sync = createWorkManagementSync(syncDependencies);
    for (let i = 0; i < 4; i++)
      assert.equal(await sync.step(linked.id), "delivered");
    assert.equal(await sync.step(linked.id), "idle");
    await service.close(
      linked.id,
      {
        kind: "completed",
        reason: "native sync test",
        evidenceArtifactIds: [],
      },
      owner,
      "close-linked",
    );
    assert.equal(
      await createWorkManagementSync(syncDependencies).step(linked.id),
      "delivered",
    );
    assert.equal(
      await createWorkManagementSync(syncDependencies).step(linked.id),
      "idle",
    );
    assert.deepEqual(
      deliveries.map((d) => d.operation.kind),
      ["create", "status", "comment", "comment", "status"],
    );
    assert.deepEqual(deliveries.at(-1)?.operation, {
      kind: "status",
      statusName: "Done",
    });

    const primary = await createTask("multi repository lifecycle");
    await service.claim(primary, owner, "claim-primary");
    const primaryIssue = await store.show(primary);
    assert.deepEqual(
      await service.claim(primary, owner, "reclaim-primary"),
      primaryIssue,
    );

    const pullA = "https://github.com/example/repo-a/pull/1";
    const pullB = "https://github.com/example/repo-b/pull/2";
    pullStates.set(pullA, true);
    pullStates.set(pullB, false);
    await service.attachArtifact(
      primary,
      {
        id: "pr-a",
        kind: "pull_request",
        uri: pullA,
        title: "PR A",
        role: "deliverable",
      },
      owner,
      "attach-pr-a",
    );
    await service.attachArtifact(
      primary,
      {
        id: "pr-b",
        kind: "pull_request",
        uri: pullB,
        title: "PR B",
        role: "deliverable",
      },
      owner,
      "attach-pr-b",
    );
    const waitStarted = new Date(now).toISOString();
    await service.waitForCheck(
      primary,
      pendingCheck("merge-both", "github_pull_request", waitStarted, {
        targets: ["pr-a", "pr-b"],
        predicate: { mode: "all" },
        onSatisfied: "close",
      }),
      owner,
      "wait-for-both",
    );
    const oneMerged = await service.reconcileTask(primary, owner);
    assert.equal(oneMerged.lifecycle?.phase, "waiting");
    assert.equal(
      oneMerged.lifecycle?.activeCheck?.lastObservation,
      "1/2 merged",
    );

    pullStates.set(pullB, true);
    now += 60_001;
    const bothMerged = await service.reconcileTask(primary, owner);
    const reconciledAgain = await service.reconcileTask(primary, owner);
    assert.equal(bothMerged.lifecycle?.phase, "done");
    assert.equal(bothMerged.status, "closed");
    assert.equal(transitionCount(reconciledAgain, "close"), 1);

    const blocker = await createTask("dependency blocker");
    const dependent = await createTask("dependency dependent");
    await service.claim(dependent, owner, "claim-dependent");
    await service.waitForDependencies(
      dependent,
      [blocker],
      owner,
      "wait-dependency",
    );
    assert.equal((await store.show(dependent)).lifecycle?.phase, "waiting");
    await mustRun("bd", ["close", blocker, "--db", storePath], root);
    const unblocked = await service.reconcileTask(dependent, owner);
    assert.equal(unblocked.lifecycle?.phase, "actionable");

    const timed = await createTask("time wait");
    await service.claim(timed, owner, "claim-time");
    const timeTarget = new Date(now + 60_000).toISOString();
    await service.waitForCheck(
      timed,
      pendingCheck("time-check", "time", new Date(now).toISOString(), {
        predicate: { at: timeTarget },
      }),
      owner,
      "wait-time",
    );
    now += 60_001;
    assert.equal(
      (await service.reconcileTask(timed, owner)).lifecycle?.phase,
      "actionable",
    );

    const manual = await createTask("manual wait");
    await service.claim(manual, owner, "claim-manual");
    await service.waitForCheck(
      manual,
      pendingCheck("manual-check", "manual", new Date(now).toISOString(), {
        predicate: { reviewAt: new Date(now).toISOString() },
      }),
      owner,
      "wait-manual",
    );
    assert.equal(
      (await service.reconcileTask(manual, owner)).lifecycle?.phase,
      "waiting",
    );
    assert.equal(
      (
        await service.reconcileTask(manual, owner, {
          manualOutcome: "satisfied",
        })
      ).lifecycle?.phase,
      "actionable",
    );

    const idle = await createTask("idle execution");
    const owned = await service.claim(idle, owner, "claim-idle");
    now += 7 * 24 * 60 * 60_000;
    const observed = await service.reconcileTask(idle, owner);
    assert.deepEqual(observed.lifecycle, owned.lifecycle);
    await service.defer(idle, "finish idle verification", owner, "defer-idle");
  } finally {
    assert.ok(root.startsWith(prefix));
    await rm(root, { recursive: true, force: true });
  }
});

test("migration report accepts Beads output larger than the Node default buffer", async () => {
  const root = await mkdtemp(join(tmpdir(), "migration-report-buffer-"));
  try {
    const bin = join(root, "bin");
    await mkdir(bin);
    const fakeBd = join(bin, "bd");
    await writeFile(
      fakeBd,
      `#!/usr/bin/env node
const command = process.argv[2];
if (command === "list") {
  console.log(JSON.stringify([{ id: "jp-large", status: "open", updated_at: "2026-09-01T00:00:00Z", description: "x".repeat(2_000_000) }]));
} else if (command === "ready") {
  console.log("[]");
} else {
  process.exitCode = 1;
}
`,
    );
    await chmod(fakeBd, 0o755);

    const result = await execFileAsync(
      process.execPath,
      [
        join(process.cwd(), "scripts", "report-lifecycle-migration.mjs"),
        "--db",
        join(root, ".beads"),
      ],
      {
        cwd: process.cwd(),
        env: {
          ...baseEnvironment,
          PATH: `${bin}:${baseEnvironment.PATH ?? ""}`,
        },
        encoding: "utf8",
      },
    );

    assert.match(result.stdout, /Task lifecycle migration report/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("migration report classifies candidates without mutation", () => {
  const issues = [
    { id: "jp-ready", status: "open", updated_at: "2026-09-01T00:00:00Z" },
    {
      id: "jp-dependency",
      status: "open",
      metadata: {
        piLifecycle: {
          version: 1,
          phase: "waiting",
          waiting: { kind: "dependency" },
          resources: [],
        },
      },
    },
    { id: "jp-manual", status: "blocked" },
    {
      id: "jp-stale",
      status: "in_progress",
      updated_at: "2026-07-01T00:00:00Z",
    },
    { id: "jp-deferred", status: "deferred" },
    { id: "jp-done", status: "closed" },
  ];

  const report = classifyMigrationCandidates(
    issues,
    new Set(["jp-ready"]),
    Date.parse("2026-09-18T00:00:00Z"),
  );
  const rendered = formatMigrationReport(report);

  assert.match(rendered, /legacy_actionable count=1 ids=jp-ready/);
  assert.match(rendered, /dependency_waiting count=1 ids=jp-dependency/);
  assert.match(rendered, /manually_blocked count=1 ids=jp-manual/);
  assert.match(rendered, /stale_in_progress count=1 ids=jp-stale/);
  assert.match(rendered, /deferred count=1 ids=jp-deferred/);
  assert.match(rendered, /done count=1 ids=jp-done/);
  assert.doesNotMatch(rendered, /retained_resource/);
});
