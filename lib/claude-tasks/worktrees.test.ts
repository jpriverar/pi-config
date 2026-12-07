import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "../task-lifecycle/v2-service-test-fixtures.js";
import { state } from "../task-lifecycle/v2-test-fixtures.js";
import { executeWorktreeOperation } from "./worktrees.js";
import type { WorktreePoolRuntime } from "../../extensions/worktree-pool/runtime.js";

const owner = {
  sessionId: "claude:owner",
  pid: process.pid,
  host: "test",
  started: 0,
};

test("worktree acquisition requires owned in-progress work", async (t) => {
  const f = await fixture(t, [{ id: "jp-one", lifecycle: state() }]);
  await assert.rejects(
    executeWorktreeOperation(
      "worktree_acquire",
      { repository: "repo", branch: "jpriverar/test" },
      owner,
      "acquire",
      {
        service: f.sut,
        serviceWithForce: () => f.sut,
        load: async () => {
          throw new Error("pool must not be reached");
        },
      },
    ),
    /owned in-progress/,
  );
});

test("orphan release rechecks exact pool ownership before any deletion, even with force", async (t) => {
  const f = await fixture(t, []);
  let deleted = false;
  const pool = {
    list: async () => ({
      repositories: [
        {
          name: "repo",
          worktrees: [
            {
              claimId: "claim-one",
              path: "/pool/one",
              owner: { ...owner, sessionId: "someone-else" },
            },
          ],
        },
      ],
    }),
    release: async (
      _repo: string,
      _claim: string,
      _owner: unknown,
      transaction: (release: () => Promise<unknown>) => Promise<unknown>,
    ) =>
      transaction(async () => {
        deleted = true;
        return { released: true };
      }),
  };
  await assert.rejects(
    executeWorktreeOperation(
      "worktree_release",
      { repository: "repo", claimId: "claim-one", force: true },
      owner,
      "release",
      {
        service: f.sut,
        serviceWithForce: () => f.sut,
        load: async () => ({ pool }) as unknown as WorktreePoolRuntime,
      },
    ),
    /owned by this conversation/,
  );
  assert.equal(deleted, false);
});

test("repair resolves an owned slot to its claim ID rather than trusting a reusable path", async (t) => {
  const f = await fixture(t, []);
  let repaired = "";
  const pool = {
    list: async () => ({
      repositories: [
        {
          name: "repo",
          worktrees: [{ claimId: "claim-one", path: "/pool/one", owner }],
        },
      ],
    }),
    repair: async (_repo: string, claim: string) => {
      repaired = claim;
      return { repaired: false };
    },
  };
  await executeWorktreeOperation(
    "worktree_repair",
    { repository: "repo", slot: "/pool/one" },
    owner,
    "repair",
    {
      service: f.sut,
      serviceWithForce: () => f.sut,
      load: async () => ({ pool }) as unknown as WorktreePoolRuntime,
    },
  );
  assert.equal(repaired, "claim-one");
});
