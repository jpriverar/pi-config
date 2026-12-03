import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { createReceiptStore, type InvocationRequest } from "./receipts.js";

const request: InvocationRequest = {
  requestId: "request-one",
  toolName: "task_claim",
  args: { requestId: "request-one", taskId: "jp-example" },
  store: "/isolated/beads/.beads",
  policyHash: "a".repeat(64),
};
const identity = {
  sessionId: "claude:11111111-1111-4111-8111-111111111111",
  agentId: null,
  toolUseId: "toolu_one",
};

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "claude-task-receipts-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = 1_000_000;
  const store = createReceiptStore({ directory, now: () => now });
  return { directory, store, advance: (ms: number) => (now += ms) };
}

test("a receipt supplies the hook identity once, not a caller-selected owner", async (t) => {
  const f = await fixture(t);
  await f.store.issue(request, identity);
  const binding = await f.store.consume(request);
  assert.equal(binding.sessionId, identity.sessionId);
  assert.equal(binding.toolUseId, "toolu_one");
  await assert.rejects(f.store.consume(request), /already consumed/);
  await assert.rejects(f.store.issue(request, identity), /already consumed/);
});

test("incomplete hook identities cannot issue receipts", async (t) => {
  const f = await fixture(t);
  for (const incomplete of [
    { ...identity, agentId: undefined },
    { ...identity, toolUseId: undefined },
  ]) {
    await assert.rejects(
      f.store.issue(request, incomplete as unknown as typeof identity),
      /invalid hook invocation identity/,
    );
  }
  assert.deepEqual(await readdir(f.directory), []);
});

test("conflicting sessions cannot replace an outstanding receipt", async (t) => {
  const f = await fixture(t);
  await f.store.issue(request, identity);
  await assert.rejects(
    f.store.issue(request, { ...identity, sessionId: "claude:other" }),
    /conflicting invocation/,
  );
  assert.equal((await f.store.consume(request)).sessionId, identity.sessionId);
});

test("argument, operation, store and policy changes cannot consume authority", async (t) => {
  const f = await fixture(t);
  await f.store.issue(request, identity);
  for (const changed of [
    { args: { ...request.args, taskId: "jp-someone-else" } },
    { toolName: "task_close" },
    { store: "/different/store" },
    { policyHash: "b".repeat(64) },
  ]) {
    await assert.rejects(
      f.store.consume({ ...request, ...changed }),
      /does not match/,
    );
  }
  assert.equal((await f.store.consume(request)).sessionId, identity.sessionId);
});

test("missing and expired hook receipts fail closed", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.store.consume(request), /missing invocation receipt/);
  await f.store.issue(request, identity);
  f.advance(300_001);
  await assert.rejects(f.store.consume(request), /expired invocation receipt/);
});

test("new invocations retire expired receipts without removing unrelated files", async (t) => {
  const f = await fixture(t);
  await f.store.issue(request, identity);
  await writeFile(join(f.directory, "keep.txt"), "unrelated");
  f.advance(300_001);
  await f.store.issue({ ...request, requestId: "request-two" }, identity);
  await assert.rejects(f.store.consume(request), /missing invocation receipt/);
  assert.ok((await readdir(f.directory)).includes("keep.txt"));
});

test("parallel consumers from independent store instances produce one winner", async (t) => {
  const f = await fixture(t);
  await f.store.issue(request, identity);
  const second = createReceiptStore({
    directory: f.directory,
    now: () => 1_000_000,
  });
  const results = await Promise.allSettled([
    f.store.consume(request),
    second.consume(request),
  ]);
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  assert.equal(
    results.filter((result) => result.status === "rejected").length,
    1,
  );
});

test("object-key ordering does not change an invocation but array ordering does", async (t) => {
  const f = await fixture(t);
  const original = { ...request, args: { a: 1, b: [2, 3] } };
  await f.store.issue(original, identity);
  await assert.rejects(
    f.store.consume({ ...original, args: { b: [3, 2], a: 1 } }),
    /does not match/,
  );
  assert.equal(
    (await f.store.consume({ ...original, args: { b: [2, 3], a: 1 } }))
      .sessionId,
    identity.sessionId,
  );
});

test("unsafe IDs and oversized arguments create no receipt", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.store.issue({ ...request, requestId: "../outside" }, identity),
    /invalid requestId/,
  );
  await assert.rejects(
    f.store.issue({ ...request, args: { text: "x".repeat(32_769) } }, identity),
    /invocation exceeds/,
  );
  assert.deepEqual(await readdir(f.directory), []);
});

test("a receipt symlink is refused without touching its target", async (t) => {
  const f = await fixture(t);
  const target = join(f.directory, "outside.json");
  await writeFile(target, "untouched", { mode: 0o600 });
  const name =
    createHash("sha256").update(request.requestId).digest("hex") + ".json";
  await symlink(target, join(f.directory, name));
  await assert.rejects(f.store.consume(request), /unsafe invocation receipt/);
  const { readFile } = await import("node:fs/promises");
  assert.equal(await readFile(target, "utf8"), "untouched");
});

test("nonprivate or symlink receipt directories are refused", async (t) => {
  const f = await fixture(t);
  await chmod(f.directory, 0o755);
  await assert.rejects(f.store.issue(request, identity), /private directory/);
  const parent = await mkdtemp(join(tmpdir(), "claude-task-receipt-parent-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const target = join(parent, "actual");
  await mkdir(target, { mode: 0o700 });
  await symlink(target, join(parent, "alias"));
  const alias = createReceiptStore({ directory: join(parent, "alias") });
  await assert.rejects(alias.issue(request, identity), /private directory/);
});
