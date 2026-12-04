import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { withFileOperationLock } from "../file-operation-lock.js";
import {
  localPidState,
  readPrivateJson,
  writePrivateJson,
} from "../task-reconciler/files.js";
import type { MetadataSender } from "../../extensions/project-status/herdr-transport.js";
import type { PaneMetadata } from "../../extensions/project-status/herdr-values.js";

interface DisplayState {
  sessionId: string;
  generation: number;
  ended: boolean;
  observedAt: number;
  sequence: number;
}

export const displaySequence = () =>
  Math.floor((performance.timeOrigin + performance.now()) * 1000);

export function createSessionDisplay(
  directory: string,
  key: string,
  startedAt: number,
  send: MetadataSender,
  signal = new AbortController().signal,
) {
  const root = join(
    directory,
    "panes",
    createHash("sha256").update(key).digest("hex"),
  );
  const path = join(root, "session.json");
  async function locked<T>(
    sessionId: string,
    operation: (state: DisplayState | undefined) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    await mkdir(root, { recursive: true, mode: 0o700 });
    const info = await lstat(root);
    if (
      !info.isDirectory() ||
      (info.mode & 0o077) !== 0 ||
      info.uid !== process.getuid?.()
    )
      throw new Error("Claude display state requires a private directory");
    return withFileOperationLock(
      root,
      { sessionId, pid: process.pid, host: hostname(), started: Date.now() },
      async () => {
        signal.throwIfAborted();
        let state: DisplayState | undefined;
        try {
          const value = (await readPrivateJson(path)) as DisplayState;
          if (
            !value ||
            typeof value.sessionId !== "string" ||
            typeof value.ended !== "boolean" ||
            ![value.generation, value.observedAt, value.sequence].every(
              (number) => Number.isSafeInteger(number) && number >= 0,
            )
          )
            throw new Error("invalid Claude display generation");
          state = value;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        return operation(state);
      },
      {
        hostname: hostname(),
        now: Date.now,
        sleep: (ms) => sleep(ms, undefined, { signal }),
        isPidAlive: localPidState,
        timeoutMs: 5000,
      },
    );
  }
  return {
    activate: (sessionId: string, restart = false) =>
      locked(sessionId, async (state) => {
        if (
          state &&
          (state.generation > startedAt ||
            (state.ended && state.observedAt >= startedAt))
        )
          return;
        if (state?.sessionId === sessionId && !state.ended && !restart) return;
        await writePrivateJson(path, {
          sessionId,
          generation: startedAt,
          ended: false,
          observedAt: startedAt,
          sequence: state?.sequence ?? 0,
        });
      }),
    publish: (
      sessionId: string,
      tokens: PaneMetadata,
      observedAt: number,
      ending = false,
    ) =>
      locked(sessionId, async (state) => {
        if (
          !state ||
          state.sessionId !== sessionId ||
          state.ended ||
          state.generation > startedAt ||
          state.observedAt > observedAt
        )
          return false;
        const sequence = Math.max(observedAt, state.sequence + 1);
        await writePrivateJson(path, {
          ...state,
          observedAt,
          sequence,
          ended: ending,
        });
        // Hold the fence until transport finishes so a replacement cannot be cleared by an older send.
        return send(tokens, sequence, signal);
      }),
  };
}
