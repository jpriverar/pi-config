import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  opendir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { withFileOperationLock } from "../file-operation-lock.js";

export interface InvocationRequest {
  requestId: string;
  toolName: string;
  args: Record<string, unknown>;
  store: string;
  policyHash: string;
}

export interface InvocationIdentity {
  sessionId: string;
  agentId: string | null;
  toolUseId: string;
}

export interface InvocationBinding extends InvocationIdentity {
  requestId: string;
  toolName: string;
  argsHash: string;
  store: string;
  policyHash: string;
  issuedAt: number;
}

interface Receipt {
  version: 1;
  binding: InvocationBinding;
  consumed: boolean;
}

const MAX_BYTES = 32 * 1024;
const TTL_MS = 5 * 60 * 1000;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const digest = /^[a-f0-9]{64}$/;

export function createReceiptStore(options: {
  directory: string;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const host = hostname();
  if (!isAbsolute(options.directory))
    throw new Error(
      "invocation receipts require an absolute private directory",
    );

  async function locked<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(options.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(options.directory);
    if (
      !info.isDirectory() ||
      (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw new Error("invocation receipts require a private directory");
    return withFileOperationLock(
      options.directory,
      {
        pid: process.pid,
        host,
        sessionId: "claude-invocations",
        started: Date.now(),
      },
      operation,
      {
        now: Date.now,
        sleep,
        hostname: host,
        timeoutMs: 5000,
        isPidAlive(pid) {
          try {
            process.kill(pid, 0);
            return "live";
          } catch (error) {
            return errorCode(error) === "ESRCH" ? "dead" : "ambiguous";
          }
        },
      },
    );
  }

  function path(requestId: string) {
    return join(options.directory, hash(requestId) + ".json");
  }

  const read = (requestId: string) => readPath(path(requestId), requestId);

  async function readPath(filePath: string, requestId: string) {
    const handle = await open(
      filePath,
      constants.O_RDWR | constants.O_NOFOLLOW,
    ).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return null;
      throw new Error(
        `unsafe invocation receipt ${requestId}: ${String(error)}`,
      );
    });
    if (!handle) return null;
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.size > MAX_BYTES ||
        (info.mode & 0o077) !== 0 ||
        (process.getuid && info.uid !== process.getuid())
      )
        throw new Error(`unsafe invocation receipt ${requestId}`);
      const raw: unknown = JSON.parse(await handle.readFile("utf8"));
      if (!isReceipt(raw) || path(raw.binding.requestId) !== filePath)
        throw new Error(`invalid invocation receipt ${requestId}`);
      return { handle, receipt: raw };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async function pruneExpired(currentId: string): Promise<void> {
    let examined = 0;
    for await (const entry of await opendir(options.directory)) {
      if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
      if (++examined > 64) break;
      let stored;
      try {
        stored = await readPath(
          join(options.directory, entry.name),
          entry.name,
        );
      } catch {
        continue;
      }
      if (!stored) continue;
      try {
        const binding = stored.receipt.binding;
        if (
          binding.requestId !== currentId &&
          now() - binding.issuedAt > TTL_MS
        )
          await unlink(path(binding.requestId));
      } finally {
        await stored.handle.close();
      }
    }
  }

  return {
    async issue(
      request: InvocationRequest,
      identity: InvocationIdentity,
    ): Promise<void> {
      const expected = fingerprint(request);
      validateIdentity(identity);
      await locked(async () => {
        await pruneExpired(request.requestId);
        const existing = await read(request.requestId);
        if (existing) {
          try {
            if (existing.receipt.consumed)
              throw new Error(
                `invocation ${request.requestId} already consumed`,
              );
            const { issuedAt: _, ...binding } = existing.receipt.binding;
            if (canonical(binding) !== canonical({ ...expected, ...identity }))
              throw new Error(`conflicting invocation ${request.requestId}`);
            requireFresh(existing.receipt.binding, now());
            return;
          } finally {
            await existing.handle.close();
          }
        }
        const receipt: Receipt = {
          version: 1,
          binding: { ...expected, ...identity, issuedAt: now() },
          consumed: false,
        };
        await writeFile(path(request.requestId), JSON.stringify(receipt), {
          flag: "wx",
          mode: 0o600,
        });
      });
    },
    async consume(request: InvocationRequest): Promise<InvocationBinding> {
      const expected = fingerprint(request);
      return locked(async () => {
        const existing = await read(request.requestId);
        if (!existing)
          throw new Error(
            `missing invocation receipt ${request.requestId}; task hook is required`,
          );
        const { handle, receipt } = existing;
        try {
          if (receipt.consumed)
            throw new Error(`invocation ${request.requestId} already consumed`);
          requireFresh(receipt.binding, now());
          const {
            sessionId: _,
            agentId: __,
            toolUseId: ___,
            issuedAt: ____,
            ...actual
          } = receipt.binding;
          if (canonical(actual) !== canonical(expected))
            throw new Error(
              `invocation receipt ${request.requestId} does not match the requested operation`,
            );
          // Persist consumption before a domain write can begin, including on transport loss.
          receipt.consumed = true;
          await handle.truncate(0);
          await handle.write(JSON.stringify(receipt), 0, "utf8");
          await handle.sync();
          return receipt.binding;
        } finally {
          await handle.close();
        }
      });
    },
  };
}

function fingerprint(request: InvocationRequest) {
  if (!identifier.test(request.requestId)) throw new Error("invalid requestId");
  if (!identifier.test(request.toolName)) throw new Error("invalid toolName");
  if (!isAbsolute(request.store) || !digest.test(request.policyHash))
    throw new Error("invalid invocation store or policy");
  const args = canonical(request.args);
  if (Buffer.byteLength(args) > MAX_BYTES)
    throw new Error("invocation exceeds 32768 bytes");
  return {
    requestId: request.requestId,
    toolName: request.toolName,
    argsHash: hash(args),
    store: request.store,
    policyHash: request.policyHash,
  };
}

function validateIdentity(identity: InvocationIdentity): void {
  if (
    typeof identity.sessionId !== "string" ||
    !/^claude:[A-Za-z0-9_-]{1,128}$/.test(identity.sessionId) ||
    (identity.agentId !== null &&
      (typeof identity.agentId !== "string" ||
        !identifier.test(identity.agentId))) ||
    typeof identity.toolUseId !== "string" ||
    !identifier.test(identity.toolUseId)
  )
    throw new Error("invalid hook invocation identity");
}

function requireFresh(binding: InvocationBinding, now: number): void {
  if (binding.issuedAt > now || now - binding.issuedAt > TTL_MS)
    throw new Error(`expired invocation receipt ${binding.requestId}`);
}

function isReceipt(value: unknown): value is Receipt {
  if (!value || typeof value !== "object") return false;
  const row = value as Receipt;
  if (row.version !== 1 || typeof row.consumed !== "boolean" || !row.binding)
    return false;
  const binding = row.binding;
  try {
    validateIdentity(binding);
    return (
      identifier.test(binding.requestId) &&
      identifier.test(binding.toolName) &&
      digest.test(binding.argsHash) &&
      digest.test(binding.policyHash) &&
      typeof binding.store === "string" &&
      isAbsolute(binding.store) &&
      Number.isSafeInteger(binding.issuedAt) &&
      binding.issuedAt >= 0
    );
  } catch {
    return false;
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value))
    return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (
    value &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  )
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map(
          (key) =>
            JSON.stringify(key) +
            ":" +
            canonical((value as Record<string, unknown>)[key]),
        )
        .join(",") +
      "}"
    );
  throw new Error("invocation arguments must be JSON values");
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}
