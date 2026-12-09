import { normalizeNextStep } from "./next-step.js";
import { listOwnedTasks, V2LifecycleOperations } from "./v2-service.js";
import { ownerOf } from "./ownership.js";
import { nativeStatusV2, validateLifecycleV2 } from "./v2-model.js";

import {
  nextCheckBackoffMs,
  type CheckAdapterRegistry,
  type CheckObservation,
  type ObserveCheckInput,
} from "./checks.js";
import {
  adoptLegacyLifecycle,
  attachArtifact as attachArtifactToLifecycle,
  canonicalizeArtifact,
  claimLifecycle,
  closeLifecycle,
  createActionableLifecycle,
  deferLifecycle,
  reopenLifecycle,
  validateLifecycle,
  waitLifecycle,
} from "./model.js";
import {
  fingerprintCheck,
  scanReconciliation,
  ReconciliationRequestError,
  reconciliationAlreadyApplied,
  reconciliationOperationId,
  type PreparedCheck,
  type ReconcileRequest,
  type ReconcileResult,
  type ReconciliationPreparation,
} from "./reconciliation.js";
import type {
  ArtifactInput,
  ConditionUpdate,
  TaskBlockInput,
  CreateTaskInput,
  Disposition,
  LifecycleCheck,
  LifecycleIssue,
  LifecycleMetadata,
  LifecycleMetadataV1,
  LifecyclePhase,
  LifecycleStatus,
  LifecycleStore,
  LockOwner,
  Mutation,
  UpdateTaskInput,
} from "./types.js";

export interface TaskLifecycleServiceDependencies {
  store: LifecycleStore;
  lifecycleWriteVersion?: 1 | 2;
  now: () => number;
  uuid: () => string;
  executionTimeoutMs: number;
  activityWriteIntervalMs?: number;
  prPollIntervalMs?: number;
  maxBackoffMs?: number;
  checkAdapters?: CheckAdapterRegistry;
}

export interface ReconcileLimits {
  taskLimit: number;
  checkLimit: number;
}

export type CloseDispositionInput = Omit<Disposition, "at">;

export function normalizeTaskUpdate(input: UpdateTaskInput): UpdateTaskInput {
  const addLabels = normalizeLabels(input.addLabels);
  const removeLabels = normalizeLabels(input.removeLabels);
  if (
    input.description !== undefined &&
    (typeof input.description !== "string" ||
      input.description.trim().length === 0 ||
      /[\u0000-\u001f\u007f]/.test(input.description))
  ) {
    throw new Error("task description is invalid");
  }
  if (
    addLabels.length === 0 &&
    removeLabels.length === 0 &&
    input.description === undefined &&
    input.nextStep === undefined
  ) {
    throw new Error("task update requires at least one change");
  }
  const removed = new Set(removeLabels);
  const overlap = addLabels.find((label) => removed.has(label));
  if (overlap !== undefined) {
    throw new Error(
      `label ${JSON.stringify(overlap)} cannot be both add and remove`,
    );
  }
  return {
    addLabels,
    removeLabels,
    ...(input.description === undefined
      ? {}
      : { description: input.description }),
    ...(input.nextStep === undefined
      ? {}
      : { nextStep: normalizeNextStep(input.nextStep) }),
  };
}

export class TaskLifecycleService {
  private readonly v2: V2LifecycleOperations;

  constructor(private readonly deps: TaskLifecycleServiceDependencies) {
    this.v2 = new V2LifecycleOperations(deps);
  }

  async create(
    input: CreateTaskInput,
    owner: LockOwner,
  ): Promise<LifecycleIssue> {
    if (this.deps.lifecycleWriteVersion === 2)
      return this.v2.create(input, owner);
    return this.deps.store.create(
      input,
      createActionableLifecycle(this.nowIso()),
      owner,
    );
  }

  async updateTask(
    taskId: string,
    input: UpdateTaskInput,
    owner: LockOwner,
  ): Promise<LifecycleIssue> {
    return this.deps.store.updateTask(
      taskId,
      normalizeTaskUpdate(input),
      owner,
      (issue) => {
        const lifecycle = this.writableLifecycle(issue);
        requireCurrentOwner(taskId, lifecycle, owner);
      },
    );
  }

  async log(
    taskId: string,
    message: string,
    owner: LockOwner,
  ): Promise<LifecycleIssue> {
    if (message.trim().length === 0) {
      throw new Error("task log message must not be empty");
    }
    return this.deps.store.appendComment(taskId, message, owner, (issue) => {
      const lifecycle = this.writableLifecycle(issue);
      requireCurrentOwner(taskId, lifecycle, owner);
      if (lifecycle.phase !== "active") {
        throw new Error(
          `task ${taskId} must be active before logging progress`,
        );
      }
    });
  }

  async claim(
    taskId: string,
    owner: LockOwner,
    operationId: string = this.deps.uuid(),
  ): Promise<LifecycleIssue> {
    if (this.deps.lifecycleWriteVersion === 2)
      return this.v2.claim(taskId, owner, operationId);
    const readyIds = await this.deps.store.readyIds();
    return this.deps.store.mutate(taskId, owner, async (issue) => {
      const owned = await this.ownedTasksForSession(owner.sessionId);
      const different = owned.find((candidate) => candidate.id !== taskId);
      if (different)
        throw new Error(
          `session already owns task ${different.id}; release it before claiming ${taskId}`,
        );
      const nowMs = this.deps.now();
      const now = new Date(nowMs).toISOString();
      const lifecycle = this.managedOrAdopted(issue, readyIds, now);
      if (lifecycle.phase === "active") {
        return this.renewExecution(issue, owner, nowMs);
      }
      const next = claimLifecycle(lifecycle, {
        operationId,
        sessionId: owner.sessionId,
        now,
        expiresAt: new Date(nowMs + this.deps.executionTimeoutMs).toISOString(),
        resourceSnapshot: {
          observedAt: now,
          resourceIds: [],
        },
      });
      return this.mutation(issue, operationId, "in_progress", next);
    });
  }

  ownedTasksForSession(sessionId: string): Promise<LifecycleIssue[]> {
    return listOwnedTasks(this.deps.store, sessionId);
  }

  block(
    taskId: string,
    input: TaskBlockInput,
    owner: LockOwner,
    operationId?: string,
  ): Promise<LifecycleIssue> {
    return this.v2.block(taskId, input, owner, operationId);
  }

  resume(
    taskId: string,
    reason: string,
    owner: LockOwner,
    operationId?: string,
  ): Promise<LifecycleIssue> {
    return this.v2.resume(taskId, reason, owner, operationId);
  }

  release(
    taskId: string,
    reason: string,
    owner: LockOwner,
    operationId?: string,
  ): Promise<LifecycleIssue> {
    return this.v2.release(taskId, reason, owner, operationId);
  }

  updateCondition(
    taskId: string,
    change: ConditionUpdate,
    owner: LockOwner,
    operationId?: string,
  ): Promise<LifecycleIssue> {
    return this.v2.updateCondition(taskId, change, owner, operationId);
  }

  async attachArtifact(
    taskId: string,
    input: ArtifactInput,
    owner: LockOwner,
    operationId: string = this.deps.uuid(),
  ): Promise<LifecycleIssue> {
    const now = this.nowIso();
    return this.deps.store.mutate(taskId, owner, (issue) => {
      const lifecycle = this.writableLifecycle(issue);
      requireCurrentOwner(taskId, lifecycle, owner);
      if (hasOperation(lifecycle, operationId)) {
        return this.mutation(issue, operationId, issue.status, lifecycle);
      }
      const artifact = canonicalizeArtifact(input, now, owner.sessionId);
      const attached = attachArtifactToLifecycle(lifecycle, artifact);
      const next = recordOperation(
        attached,
        operationId,
        "attach_artifact",
        now,
        owner.sessionId,
      );
      return this.mutation(issue, operationId, issue.status, next);
    });
  }

  async recordObservedArtifacts(
    taskId: string,
    inputs: readonly ArtifactInput[],
    owner: LockOwner,
    operationId: string,
  ): Promise<LifecycleIssue> {
    if (inputs.length === 0) {
      throw new Error("observed artifacts must not be empty");
    }
    const now = this.nowIso();
    return this.deps.store.mutate(taskId, owner, (issue) => {
      const lifecycle = this.writableLifecycle(issue);
      requireCurrentOwner(taskId, lifecycle, owner);
      if (hasOperation(lifecycle, operationId)) {
        return this.mutation(issue, operationId, issue.status, lifecycle);
      }

      let attached = lifecycle;
      try {
        const artifacts = inputs.map((input) =>
          canonicalizeArtifact(input, now, owner.sessionId),
        );
        for (const artifact of artifacts) {
          attached = attachArtifactToLifecycle(attached, artifact);
        }
      } catch {
        throw new Error("observed artifact batch is invalid");
      }
      const next = recordOperation(
        attached,
        operationId,
        "observe_artifacts",
        now,
        owner.sessionId,
      );
      return this.mutation(issue, operationId, issue.status, next);
    });
  }

  async waitForDependencies(
    taskId: string,
    blockerIds: readonly string[],
    owner: LockOwner,
    operationId: string = this.deps.uuid(),
  ): Promise<LifecycleIssue> {
    const blockers = [...new Set(blockerIds)];
    if (blockers.length === 0) {
      throw new Error("dependency wait requires at least one blocker task ID");
    }
    const now = this.nowIso();
    return this.deps.store.mutate(taskId, owner, async (issue, addBlockers) => {
      const lifecycle = requireManaged(issue);
      if (hasOperation(lifecycle, operationId)) return null;
      requireCurrentOwner(taskId, lifecycle, owner);
      const updated = await addBlockers(blockers);
      const next = waitLifecycle(requireManaged(updated), {
        operationId,
        kind: "dependency",
        now,
      });
      return this.mutation(updated, operationId, "open", next);
    });
  }

  async waitForCheck(
    taskId: string,
    check: LifecycleCheck,
    owner: LockOwner,
    operationId: string = this.deps.uuid(),
  ): Promise<LifecycleIssue> {
    const current = await this.deps.store.show(taskId);
    const lifecycle = requireManaged(current);
    if (hasOperation(lifecycle, operationId)) return current;
    requireCurrentOwner(taskId, lifecycle, owner);
    const now = this.nowIso();
    return this.deps.store.mutate(taskId, owner, (issue) => {
      const latest = requireManaged(issue);
      requireCurrentOwner(taskId, latest, owner);
      const next = waitLifecycle(latest, {
        operationId,
        now,
        kind: "check",
        check,
      });
      return this.mutation(issue, operationId, "blocked", next);
    });
  }

  async waitOnExistingCondition(
    taskId: string,
    owner: LockOwner,
    operationId: string = this.deps.uuid(),
  ): Promise<LifecycleIssue> {
    const current = await this.deps.store.show(taskId);
    const lifecycle = requireManaged(current);
    if (hasOperation(lifecycle, operationId)) return current;
    requireCurrentOwner(taskId, lifecycle, owner);
    const hasUnresolvedBlockers = current.dependencies.some(
      (dependency) =>
        dependency.dependencyType === "blocks" &&
        dependency.status !== "closed",
    );
    const kind =
      lifecycle.waiting?.kind ?? (hasUnresolvedBlockers ? "dependency" : null);
    if (kind === null) {
      throw new Error(`task ${taskId} has no unresolved waiting condition`);
    }
    if (kind === "check" && lifecycle.activeCheck === null) {
      throw new Error(`task ${taskId} has no active check to wait on`);
    }
    const now = this.nowIso();
    return this.deps.store.mutate(taskId, owner, (issue) => {
      const latest = requireManaged(issue);
      requireCurrentOwner(taskId, latest, owner);
      const next = waitLifecycle(latest, {
        operationId,
        now,
        kind,
        ...(kind === "check" ? { check: latest.activeCheck! } : {}),
      });
      return this.mutation(
        issue,
        operationId,
        kind === "check" ? "blocked" : "open",
        next,
      );
    });
  }

  async defer(
    taskId: string,
    reason: string,
    owner: LockOwner,
    operationId: string = this.deps.uuid(),
  ): Promise<LifecycleIssue> {
    if (this.deps.lifecycleWriteVersion === 2)
      return this.v2.defer(taskId, reason, owner, operationId);
    const current = await this.deps.store.show(taskId);
    const lifecycle = requireManaged(current);
    if (hasOperation(lifecycle, operationId)) return current;
    requireCurrentOwner(taskId, lifecycle, owner);
    const now = this.nowIso();
    return this.deps.store.mutate(taskId, owner, (issue) => {
      const latest = requireManaged(issue);
      requireCurrentOwner(taskId, latest, owner);
      const next = deferLifecycle(latest, { operationId, now, reason });
      return this.mutation(issue, operationId, "deferred", next);
    });
  }

  async close(
    taskId: string,
    disposition: CloseDispositionInput,
    owner: LockOwner,
    operationId: string = this.deps.uuid(),
  ): Promise<LifecycleIssue> {
    if (this.deps.lifecycleWriteVersion === 2)
      return this.v2.close(taskId, disposition, owner, operationId);
    const current = await this.deps.store.show(taskId);
    const lifecycle = requireManaged(current);
    if (lifecycle.phase === "active") {
      requireCurrentOwner(taskId, lifecycle, owner);
    }
    if (disposition.kind === "completed" && hasUnresolvedCondition(current)) {
      throw new Error(
        `task ${taskId} has an unresolved condition and cannot be completed`,
      );
    }
    const now = this.nowIso();
    return this.deps.store.mutate(taskId, owner, (issue) => {
      const latest = requireManaged(issue);
      if (latest.phase === "active") {
        requireCurrentOwner(taskId, latest, owner);
      }
      if (disposition.kind === "completed" && hasUnresolvedCondition(issue)) {
        throw new Error(
          `task ${taskId} has an unresolved condition and cannot be completed`,
        );
      }
      const relinquished =
        latest.phase === "active" ? { ...latest, execution: null } : latest;
      const next = closeLifecycle(relinquished, {
        operationId,
        now,
        disposition: { ...disposition, at: now },
      });
      return this.mutation(issue, operationId, "closed", next);
    });
  }

  async reopen(
    taskId: string,
    reason: string,
    owner: LockOwner,
    operationId: string = this.deps.uuid(),
  ): Promise<LifecycleIssue> {
    if (this.deps.lifecycleWriteVersion === 2)
      return this.v2.reopen(taskId, reason, owner, operationId);
    const now = this.nowIso();
    return this.deps.store.mutate(taskId, owner, (issue) => {
      const lifecycle = requireManaged(issue);
      const hasUnresolvedBlockers = issue.dependencies.some(
        (dependency) =>
          dependency.dependencyType === "blocks" &&
          dependency.status !== "closed",
      );
      const next = reopenLifecycle(lifecycle, {
        operationId,
        now,
        reason,
        hasUnresolvedBlockers,
      });
      return this.mutation(issue, operationId, "open", next);
    });
  }

  async reconcileTask(
    taskId: string,
    owner: LockOwner,
    input: ObserveCheckInput = {},
  ): Promise<LifecycleIssue> {
    const request: ReconcileRequest = { taskId, requestId: this.deps.uuid() };
    if (input.manualOutcome !== undefined) {
      request.manualOutcome = input.manualOutcome;
      request.expectedCheckFingerprint =
        fingerprintCheck(await this.deps.store.show(taskId)) ?? undefined;
    }
    const result = await this.prepareReconciliation(request, owner);
    if (result.kind === "complete") return result.issue;
    if (this.deps.checkAdapters === undefined) {
      throw new Error("check reconciliation requires configured adapters");
    }
    const observation = await this.deps.checkAdapters.observe(
      result.prepared.check,
      result.prepared.artifacts,
      input,
    );
    return (await this.applyReconciliation(result.prepared, observation, owner))
      .issue;
  }

  async prepareReconciliation(
    request: ReconcileRequest,
    owner: LockOwner,
  ): Promise<ReconciliationPreparation> {
    if (this.deps.lifecycleWriteVersion === 2)
      return this.v2.prepareReconciliation(request, owner);
    const operationId = reconciliationOperationId(request);
    const taskId = request.taskId;
    const current = await this.deps.store.show(taskId);
    const complete = (
      issue: LifecycleIssue,
      outcome: ReconcileResult["outcome"] = "unchanged",
    ): ReconciliationPreparation => ({ kind: "complete", issue, outcome });
    if (reconciliationAlreadyApplied(current, operationId))
      return complete(current, "already_applied");
    const validateManual = (issue: LifecycleIssue): void => {
      if (request.manualOutcome === undefined) return;
      if (
        issue.lifecycle?.version !== 1 ||
        issue.lifecycle.activeCheck?.kind !== "manual" ||
        issue.lifecycle.waiting?.kind !== "check"
      ) {
        throw new ReconciliationRequestError(
          "manual_check_required",
          `task ${taskId} does not retain a manual check`,
        );
      }
      if (request.expectedCheckFingerprint === undefined)
        throw new ReconciliationRequestError(
          "invalid_request",
          `task ${taskId} manual outcome requires a check fingerprint`,
        );
      if (fingerprintCheck(issue) !== request.expectedCheckFingerprint)
        throw new ReconciliationRequestError(
          "check_changed",
          `task ${taskId} check changed before reconciliation`,
        );
    };
    validateManual(current);
    const lifecycle =
      current.lifecycle === null ? null : requireManaged(current);
    if (lifecycle === null) return complete(current);
    if (
      (lifecycle.phase !== "waiting" && lifecycle.phase !== "active") ||
      lifecycle.waiting === null
    )
      return complete(current);
    if (lifecycle.waiting.kind === "dependency") {
      if (
        current.dependencies.some(
          (dependency) =>
            dependency.dependencyType === "blocks" &&
            dependency.status !== "closed",
        )
      )
        return complete(current);
      let outcome: ReconcileResult["outcome"] = "stale";
      const updated = await this.deps.store.mutate(taskId, owner, (issue) => {
        if (reconciliationAlreadyApplied(issue, operationId)) {
          outcome = "already_applied";
          return null;
        }
        const latest = issue.lifecycle;
        if (
          latest?.version !== 1 ||
          (latest.phase !== "waiting" && latest.phase !== "active") ||
          latest.waiting?.kind !== "dependency" ||
          issue.dependencies.some(
            (dependency) =>
              dependency.dependencyType === "blocks" &&
              dependency.status !== "closed",
          )
        )
          return null;
        const now = this.nowIso();
        const next =
          latest.phase === "active"
            ? finishActiveWaiting(
                latest,
                operationId,
                "dependencies_satisfied",
                now,
                null,
              )
            : finishWaiting(
                latest,
                operationId,
                "dependencies_satisfied",
                now,
                null,
              );
        outcome = "applied";
        return this.mutation(
          issue,
          operationId,
          latest.phase === "active" ? "in_progress" : "open",
          next,
        );
      });
      return complete(updated, outcome);
    }
    const check = lifecycle.activeCheck;
    if (check === null) return complete(current);
    if (
      request.manualOutcome === undefined &&
      (check.kind === "manual" ||
        (check.nextCheckAt !== null &&
          Date.parse(check.nextCheckAt) > this.deps.now()))
    )
      return complete(current);
    validateManual(current);
    return {
      kind: "observe",
      prepared: {
        taskId,
        operationId,
        fingerprint: fingerprintCheck(current)!,
        check: structuredClone(check),
        artifacts: structuredClone(lifecycle.artifacts),
        ...(request.manualOutcome === undefined
          ? {}
          : { manualOutcome: request.manualOutcome }),
      },
    };
  }

  async applyReconciliation(
    prepared: PreparedCheck,
    observation: CheckObservation,
    owner: LockOwner,
  ): Promise<ReconcileResult> {
    if (
      this.deps.lifecycleWriteVersion === 2 &&
      prepared.lifecycleVersion === 2
    )
      return this.v2.applyReconciliation(prepared, observation, owner);
    const { taskId, operationId } = prepared;
    let outcome: ReconcileResult["outcome"] = "stale";
    const updated = await this.deps.store.mutate(taskId, owner, (issue) => {
      if (reconciliationAlreadyApplied(issue, operationId)) {
        outcome = "already_applied";
        return null;
      }
      const latest = issue.lifecycle;
      if (
        prepared.lifecycleVersion === 2 ||
        latest?.version !== 1 ||
        (latest.phase !== "waiting" && latest.phase !== "active") ||
        latest.waiting?.kind !== "check" ||
        latest.activeCheck === null ||
        fingerprintCheck(issue) !== prepared.fingerprint
      )
        return null;
      if (
        latest.activeCheck.kind === "manual" &&
        prepared.manualOutcome === undefined &&
        (observation.outcome === "satisfied" ||
          observation.outcome === "action_required")
      ) {
        throw new Error(
          `task ${taskId} check requires an explicit manual outcome`,
        );
      }
      if (
        prepared.manualOutcome !== undefined &&
        observation.outcome !== prepared.manualOutcome
      ) {
        throw new Error(
          `task ${taskId} observation does not match the explicit manual outcome`,
        );
      }
      const now = this.nowIso();
      outcome = "applied";
      const check = {
        ...latest.activeCheck,
        state: observation.outcome,
        lastCheckedAt: now,
        lastObservation: observation.observation,
      };
      if (observation.outcome === "pending") {
        check.errorCount = 0;
        check.nextCheckAt =
          check.kind === "manual"
            ? null
            : new Date(
                this.deps.now() + (this.deps.prPollIntervalMs ?? 900_000),
              ).toISOString();
        const next = recordCheckObservation(
          { ...latest, activeCheck: check },
          operationId,
          now,
        );
        return this.mutation(
          issue,
          operationId,
          latest.phase === "active" ? "in_progress" : "blocked",
          next,
        );
      }
      if (observation.outcome === "error") {
        check.errorCount = latest.activeCheck.errorCount + 1;
        check.nextCheckAt =
          check.kind === "manual"
            ? null
            : new Date(
                this.deps.now() +
                  nextCheckBackoffMs(
                    check.errorCount,
                    this.deps.prPollIntervalMs ?? 900_000,
                    this.deps.maxBackoffMs ?? 21_600_000,
                  ),
              ).toISOString();
        const next = recordCheckObservation(
          { ...latest, activeCheck: check },
          operationId,
          now,
        );
        return this.mutation(
          issue,
          operationId,
          latest.phase === "active" ? "in_progress" : "blocked",
          next,
        );
      }
      check.nextCheckAt = null;
      if (latest.phase === "active") {
        const type =
          observation.outcome === "satisfied"
            ? "check_satisfied"
            : "check_action_required";
        const next = finishActiveWaiting(latest, operationId, type, now, check);
        return this.mutation(issue, operationId, "in_progress", next);
      }
      if (
        observation.outcome === "satisfied" &&
        check.onSatisfied === "close"
      ) {
        const next = closeLifecycle(
          { ...latest, activeCheck: check },
          {
            operationId,
            now,
            disposition: {
              kind: "completed",
              reason: `check ${check.id} satisfied: ${observation.observation}`,
              at: now,
              evidenceArtifactIds: check.targetArtifactIds,
            },
          },
        );
        return this.mutation(issue, operationId, "closed", next);
      }
      const type =
        observation.outcome === "satisfied"
          ? "check_satisfied"
          : "check_action_required";
      const next = finishWaiting(latest, operationId, type, now, check);
      return this.mutation(issue, operationId, "open", next);
    });
    return { outcome, issue: updated };
  }

  async reconcileDue(
    owner: LockOwner,
    limits: ReconcileLimits,
  ): Promise<LifecycleIssue[]> {
    if (this.deps.lifecycleWriteVersion === 2) {
      const scan = await scanReconciliation(
        this.deps.store,
        this.deps.now(),
        2,
      );
      const results: LifecycleIssue[] = [];
      let checks = 0;
      for (const candidate of scan.candidates) {
        if (results.length >= limits.taskLimit) break;
        const prepared = await this.prepareReconciliation(
          { taskId: candidate.taskId, requestId: this.deps.uuid() },
          owner,
        );
        if (prepared.kind === "complete") results.push(prepared.issue);
        else if (checks >= limits.checkLimit)
          results.push(await this.deps.store.show(candidate.taskId));
        else {
          if (this.deps.checkAdapters === undefined)
            throw new Error(
              "reconciliation requires configured check adapters",
            );
          checks++;
          const observation = await this.deps.checkAdapters.observe(
            prepared.prepared.check,
            prepared.prepared.artifacts,
            { manualOutcome: prepared.prepared.manualOutcome },
          );
          results.push(
            (
              await this.applyReconciliation(
                prepared.prepared,
                observation,
                owner,
              )
            ).issue,
          );
        }
      }
      return results;
    }
    const issues = await this.deps.store.list([
      "open",
      "in_progress",
      "blocked",
    ]);
    const results: LifecycleIssue[] = [];
    let checks = 0;
    for (const issue of issues) {
      if (results.length >= limits.taskLimit) break;
      if (issue.lifecycle?.version !== 1) continue;
      if (
        (issue.lifecycle?.phase === "waiting" ||
          issue.lifecycle?.phase === "active") &&
        issue.lifecycle.waiting?.kind === "check"
      ) {
        if (checks >= limits.checkLimit) continue;
        checks += 1;
      }
      results.push(await this.reconcileTask(issue.id, owner));
    }
    return results;
  }

  async refreshSessionActivity(owner: LockOwner): Promise<LifecycleIssue[]> {
    if (this.deps.lifecycleWriteVersion === 2) {
      const owned = await this.ownedTasksForSession(owner.sessionId);
      if (owned.length > 1)
        throw new Error(
          `session ${owner.sessionId} owns multiple tasks; ownership is unavailable`,
        );
      const results: LifecycleIssue[] = [];
      const nowMs = this.deps.now();
      const interval = this.deps.activityWriteIntervalMs ?? 300_000;
      for (const issue of owned) {
        const before = this.writableLifecycle(issue);
        const captured = ownerOf(before)!;
        if (
          nowMs <= Date.parse(captured.lastActivityAt) ||
          nowMs - Date.parse(captured.lastActivityAt) < interval
        )
          continue;
        results.push(
          await this.deps.store.mutate(issue.id, owner, (latestIssue) => {
            const latest = this.writableLifecycle(latestIssue);
            if (
              latest.version !== 2 ||
              latest.owner?.sessionId !== owner.sessionId ||
              latest.owner.claimedAt !== captured.claimedAt
            )
              return null;
            if (
              nowMs <= Date.parse(latest.owner.lastActivityAt) ||
              nowMs - Date.parse(latest.owner.lastActivityAt) < interval
            )
              return null;
            const now = new Date(nowMs).toISOString();
            const operationId = `activity:${owner.sessionId}:${now}`;
            const next = recordCheckObservation(
              { ...latest, owner: { ...latest.owner, lastActivityAt: now } },
              operationId,
              now,
              "owner_activity",
            );
            return this.mutation(
              latestIssue,
              operationId,
              latestIssue.status,
              next,
            );
          }),
        );
      }
      return results;
    }
    const issues = await this.deps.store.list(["in_progress"]);
    const nowMs = this.deps.now();
    const interval = this.deps.activityWriteIntervalMs ?? 300_000;
    const results: LifecycleIssue[] = [];
    for (const issue of issues) {
      if (issue.lifecycle?.version !== 1) continue;
      const execution = issue.lifecycle.execution;
      if (
        issue.lifecycle?.phase !== "active" ||
        execution?.sessionId !== owner.sessionId ||
        nowMs - Date.parse(execution.lastActivityAt) < interval
      ) {
        continue;
      }
      results.push(
        await this.deps.store.mutate(issue.id, owner, (latest) =>
          this.renewExecution(latest, owner, this.deps.now()),
        ),
      );
    }
    return results;
  }

  async activeTasksForSession(sessionId: string): Promise<LifecycleIssue[]> {
    if (this.deps.lifecycleWriteVersion === 2) {
      const owned = await this.ownedTasksForSession(sessionId);
      if (owned.length > 1)
        throw new Error(
          `session ${sessionId} owns multiple tasks; ownership is unavailable`,
        );
      return owned.filter(
        (issue) => this.writableLifecycle(issue).phase === "active",
      );
    }
    const issues = await this.deps.store.list(["in_progress"]);
    return issues
      .filter(
        (issue) =>
          issue.lifecycle?.phase === "active" &&
          ownerOf(issue.lifecycle)?.sessionId === sessionId,
      )
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  async hasActiveTask(sessionId: string): Promise<boolean> {
    return (await this.activeTasksForSession(sessionId)).length > 0;
  }

  private renewExecution(
    issue: LifecycleIssue,
    owner: LockOwner,
    nowMs: number,
  ): Mutation | null {
    const lifecycle = requireManaged(issue);
    requireCurrentOwner(issue.id, lifecycle, owner);
    const execution = lifecycle.execution!;
    if (nowMs <= Date.parse(execution.lastActivityAt)) return null;
    const now = new Date(nowMs).toISOString();
    const operationId = `activity:${owner.sessionId}:${now}`;
    const next = recordCheckObservation(
      {
        ...lifecycle,
        execution: {
          ...execution,
          lastActivityAt: now,
          expiresAt: new Date(
            nowMs + this.deps.executionTimeoutMs,
          ).toISOString(),
        },
      },
      operationId,
      now,
      "execution_activity",
    );
    return this.mutation(issue, operationId, "in_progress", next);
  }

  private managedOrAdopted(
    issue: LifecycleIssue,
    readyIds: ReadonlySet<string>,
    now: string,
  ): LifecycleMetadataV1 {
    if (issue.lifecycle !== null) return requireManaged(issue);
    if (Object.hasOwn(issue.metadata, "piLifecycle")) {
      throw new Error(
        `task ${issue.id} has invalid or unsupported piLifecycle metadata`,
      );
    }
    return adoptLegacyLifecycle(issue, readyIds, now).lifecycle;
  }

  private mutation(
    issue: LifecycleIssue,
    operationId: string,
    status: LifecycleStatus,
    lifecycle: LifecycleMetadata,
  ): Mutation {
    if (lifecycle.version === 1)
      validateLifecycle(lifecycle, { ...issue, status, lifecycle });
    else validateLifecycleV2(lifecycle, { ...issue, status, lifecycle });
    return { operationId, status, lifecycle };
  }

  private writableLifecycle(issue: LifecycleIssue): LifecycleMetadata {
    const lifecycle = requireManagedAny(issue);
    const version = this.deps.lifecycleWriteVersion ?? 1;
    if (lifecycle.version !== version)
      throw new Error(
        `task ${issue.id} requires lifecycle write version ${lifecycle.version}, configured ${version}`,
      );
    if (lifecycle.version === 2 && issue.status !== nativeStatusV2(lifecycle))
      throw new Error(
        `task ${issue.id} lifecycle phase conflicts with native status ${issue.status}`,
      );
    return lifecycle;
  }

  private nowIso(): string {
    return new Date(this.deps.now()).toISOString();
  }
}

function hasUnresolvedCondition(issue: LifecycleIssue): boolean {
  return (
    issue.dependencies.some(
      (dependency) =>
        dependency.dependencyType === "blocks" &&
        dependency.status !== "closed",
    ) ||
    (issue.lifecycle !== null && issue.lifecycle.activeCheck !== null)
  );
}

function requireManagedAny(issue: LifecycleIssue): LifecycleMetadata {
  if (issue.lifecycle === null)
    throw new Error(`task ${issue.id} has no valid piLifecycle metadata`);
  return issue.lifecycle;
}

function requireManaged(issue: LifecycleIssue): LifecycleMetadataV1 {
  if (issue.lifecycle === null) {
    throw new Error(`task ${issue.id} has no valid piLifecycle metadata`);
  }
  if (issue.lifecycle.version !== 1)
    throw new Error(
      `task ${issue.id} cannot use a lifecycle write version 1 operation on version ${issue.lifecycle.version}`,
    );
  return issue.lifecycle;
}

function requireCurrentOwner(
  taskId: string,
  lifecycle: LifecycleMetadata,
  owner: LockOwner,
): void {
  requireCurrentOwnerSession(taskId, lifecycle, owner.sessionId);
}

function requireCurrentOwnerSession(
  taskId: string,
  lifecycle: LifecycleMetadata,
  expectedSessionId: string,
): void {
  if (lifecycle.phase !== "active")
    throw new Error(`task ${taskId} is not actively owned`);
  const current = ownerOf(lifecycle);
  if (current === null) throw new Error(`task ${taskId} is not actively owned`);
  if (current.sessionId !== expectedSessionId)
    throw new Error(
      `task ${taskId} is owned by active session ${current.sessionId}`,
    );
}

function finishActiveWaiting(
  lifecycle: LifecycleMetadataV1,
  operationId: string,
  type: string,
  now: string,
  check: LifecycleCheck | null,
): LifecycleMetadataV1 {
  return {
    ...lifecycle,
    waiting: null,
    activeCheck: null,
    checkHistory:
      check === null
        ? lifecycle.checkHistory
        : [...lifecycle.checkHistory, check],
    lastProgressAt: now,
    transitionHistory: [
      ...lifecycle.transitionHistory,
      {
        operationId,
        type,
        at: now,
        from: "active",
        to: "active",
        sessionId: lifecycle.execution?.sessionId,
      },
    ],
  };
}

function finishWaiting(
  lifecycle: LifecycleMetadataV1,
  operationId: string,
  type: string,
  now: string,
  check: LifecycleCheck | null,
): LifecycleMetadataV1 {
  return {
    ...lifecycle,
    phase: "actionable",
    waiting: null,
    activeCheck: null,
    checkHistory:
      check === null
        ? lifecycle.checkHistory
        : [...lifecycle.checkHistory, check],
    stateEnteredAt: now,
    lastProgressAt: now,
    transitionHistory: [
      ...lifecycle.transitionHistory,
      {
        operationId,
        type,
        at: now,
        from: lifecycle.phase,
        to: "actionable",
      },
    ],
  };
}

function recordCheckObservation<T extends LifecycleMetadata>(
  lifecycle: T,
  operationId: string,
  now: string,
  type = "check_observed",
): T {
  if (hasOperation(lifecycle, operationId)) return lifecycle;
  return {
    ...lifecycle,
    transitionHistory: [
      ...lifecycle.transitionHistory,
      {
        operationId,
        type,
        at: now,
        from: lifecycle.phase,
        to: lifecycle.phase,
      },
    ],
  };
}

function normalizeLabels(labels: readonly string[]): string[] {
  const normalized = labels.map((label) => label.trim());
  const empty = normalized.find((label) => label.length === 0);
  if (empty !== undefined) {
    throw new Error("task labels must not be empty");
  }
  return [...new Set(normalized)];
}

function recordOperation<T extends LifecycleMetadata>(
  lifecycle: T,
  operationId: string,
  type: string,
  at: string,
  sessionId?: string,
): T {
  if (hasOperation(lifecycle, operationId)) return lifecycle;
  const phase: LifecyclePhase = lifecycle.phase;
  return {
    ...lifecycle,
    lastProgressAt: at,
    transitionHistory: [
      ...lifecycle.transitionHistory,
      {
        operationId,
        type,
        at,
        from: phase,
        to: phase,
        ...(sessionId === undefined ? {} : { sessionId }),
      },
    ],
  };
}

function hasOperation(
  lifecycle: Pick<LifecycleMetadata, "transitionHistory">,
  operationId: string,
): boolean {
  return lifecycle.transitionHistory.some(
    (transition) => transition.operationId === operationId,
  );
}

function unchangedMutation(
  issue: LifecycleIssue,
  operationId: string,
): Mutation {
  const lifecycle = requireManagedAny(issue);
  if (!hasOperation(lifecycle, operationId)) {
    throw new Error(
      `task ${issue.id} changed before timeout reconciliation could be recorded`,
    );
  }
  return { operationId, status: issue.status, lifecycle };
}
