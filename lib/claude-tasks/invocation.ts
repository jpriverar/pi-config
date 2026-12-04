import { createHash } from "node:crypto";

export interface InvocationIdentity {
  sessionId: string;
  agentId: string | null;
  toolUseId: string;
}

export function requestFingerprint(
  name: string,
  args: Record<string, unknown>,
  store: string,
  policyHash: string,
): string {
  const input = canonical({ name, args, store, policyHash });
  if (Buffer.byteLength(input) > 32 * 1024)
    throw new Error("task invocation exceeds 32 KiB");
  // This detects changed configuration/arguments, not caller authority.
  return createHash("sha256").update(input).digest("hex");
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
  throw new Error("task invocation must contain JSON values");
}
