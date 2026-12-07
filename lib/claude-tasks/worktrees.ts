import type { WorktreePoolRuntime } from "../../extensions/worktree-pool/runtime.js";
import type {
  TaskLifecycleService,
  TaskLifecyclePoolPort,
} from "../task-lifecycle/service.js";
import type { LockOwner } from "../task-lifecycle/types.js";

export type PoolLoader = (
  repository: string | undefined,
  purpose: "identity" | "acquire",
) => Promise<WorktreePoolRuntime>;

export function createTaskPoolPort(
  load: PoolLoader,
  force = false,
): TaskLifecyclePoolPort {
  return {
    list: async (repository) =>
      (await load(repository, "identity")).pool.list(repository),
    withClaimObservation: async (repository, claimId, owner, operation) =>
      (await load(repository, "identity")).pool.withClaimObservation(
        repository,
        claimId,
        owner,
        operation,
      ),
    acquire: async (request, owner, identity) =>
      (await load(request.repository, "acquire")).pool.acquire(
        request,
        owner,
        identity,
      ),
    release: async (repository, claimId, owner, transaction) =>
      (await load(repository, "identity")).pool.release(
        repository,
        claimId,
        owner,
        transaction,
        { force },
      ),
  };
}

export async function executeWorktreeOperation(
  name: string,
  params: Record<string, any>,
  owner: LockOwner,
  operationId: string,
  deps: {
    service: TaskLifecycleService;
    serviceWithForce(force: boolean): TaskLifecycleService;
    load: PoolLoader;
  },
): Promise<unknown> {
  if (name === "worktree_acquire") {
    const active = await deps.service.activeTasksForSession(owner.sessionId);
    if (active.length !== 1)
      throw new Error(
        "worktree acquisition requires exactly one owned in-progress task",
      );
    return deps.service.acquireWorktree(
      {
        taskId: active[0].id,
        repository: params.repository,
        branch: params.branch,
        ...(params.startPoint === undefined
          ? {}
          : { startPoint: params.startPoint }),
      },
      owner,
      operationId,
    );
  }
  const { pool } = await deps.load(params.repository, "identity");
  if (name === "worktree_list") return pool.list(params.repository);
  const requireOwner = async (input: string) => {
    const listed = await pool.list(params.repository);
    const found = listed.repositories
      .flatMap((repository) => repository.worktrees)
      .filter((slot) => slot.claimId === input || slot.path === input);
    if (
      found.length !== 1 ||
      !found[0].claimId ||
      found[0].owner?.sessionId !== owner.sessionId
    )
      throw new Error(
        `worktree ${input} is not unambiguously owned by this conversation`,
      );
    return found[0].claimId;
  };
  if (name === "worktree_repair")
    return pool.repair(
      params.repository,
      await requireOwner(params.slot),
      owner,
    );
  if (name !== "worktree_release")
    throw new Error(`unsupported worktree operation ${name}`);
  const associated = await deps.service.associatedTasksForClaim(params.claimId);
  if (associated.length > 1)
    throw new Error("ambiguous task association for worktree release");
  if (associated.length === 1) {
    const task = associated[0];
    const resource = task.lifecycle?.resources.find(
      (entry) => entry.claimId === params.claimId,
    );
    if (resource?.repository !== params.repository)
      throw new Error(
        "worktree repository does not match its task association",
      );
    return deps
      .serviceWithForce(params.force === true)
      .releaseWorktree(task.id, params.claimId, owner, operationId);
  }
  return pool.release(
    params.repository,
    params.claimId,
    owner,
    async (release) => {
      await requireOwner(params.claimId);
      return release();
    },
    { force: params.force === true },
  );
}
