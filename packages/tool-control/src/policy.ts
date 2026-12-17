import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ToolInvocation } from "@hagent/core";
import type { OperationStore } from "./store.js";

export type Request = Omit<ToolInvocation, "execute" | "authorize">;
type Key = string | ((request: Request) => string);
export interface Policy {
  deduplicate?:
    "none" | "operation" | "arguments" | ((request: Request) => string);
  scope?: "run" | "turn" | ((request: Request) => string);
  duplicate?: "reject" | "reuse" | "join";
  resource?: Key | false;
  limit?: number;
  wait?: "queue" | "reject" | number;
  retainMs?: number;
  saveResult?: boolean;
}
export interface Settings {
  store?: OperationStore;
  /** Trusted host identity boundary, including the result's audience. */
  namespace: Key;
  operationId?: Key;
  /** Link the opaque record to a host audit log before execution. */
  onReserved?(id: string, request: Request): void | Promise<void>;
  defaults?: Policy;
  effects?: Partial<Record<Request["sideEffect"], Policy>>;
  tools?: Record<string, Policy>;
  enforce?: Policy;
  maxRecords?: number;
  pollMs?: number;
}
export function json(value: unknown) {
  const text = JSON.stringify(value);
  if (text === undefined || !isDeepStrictEqual(JSON.parse(text), value))
    throw new TypeError("Expected lossless JSON");
  return text;
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}
function hash(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
export function integer(n: number, min = 1) {
  if (!Number.isSafeInteger(n) || n < min)
    throw RangeError("Invalid control limit");
  return n;
}
export function policy(config: Settings, req: Request) {
  const name = req.call.name;
  const tools = config.tools;
  const p = {
    ...config.defaults,
    ...config.effects?.[req.sideEffect],
    ...(tools && Object.hasOwn(tools, name) ? tools[name] : {}),
    ...config.enforce,
  };
  function resolve(k: Key | undefined) {
    const value = typeof k === "function" ? k(req) : k;
    if (typeof value !== "string" || !value)
      throw TypeError("Missing control key");
    return value;
  }
  const mode = p.deduplicate ?? "none";
  const namespace = resolve(config.namespace);
  const resource =
    p.resource === false
      ? ""
      : p.resource !== undefined || req.concurrencyKey !== undefined
        ? hash("resource", resolve(p.resource ?? req.concurrencyKey))
        : "";
  const limit = integer(p.limit ?? 1);
  if (p.limit !== undefined && !resource) throw TypeError("Missing resource");
  const wait = p.wait ?? "queue";
  if (typeof wait === "number") integer(wait, 0);
  if (p.retainMs !== undefined) integer(p.retainMs);
  if (mode === "none")
    return { ...p, limit, wait, resource, key: "", fingerprint: "" };
  const args = canonical(JSON.parse(json(req.call.args)));
  const fingerprint = hash(name, args, resource);
  const scope =
    p.scope === "run"
      ? req.runId
      : p.scope === "turn"
        ? JSON.stringify([req.runId, req.turn])
        : p.scope === undefined
          ? ""
          : resolve(p.scope);
  const identity =
    mode === "operation"
      ? resolve(config.operationId)
      : mode === "arguments"
        ? fingerprint
        : resolve(mode);
  const key = hash(
    namespace,
    scope,
    typeof mode === "function" ? "custom" : mode,
    identity,
  );
  return { ...p, limit, wait, resource, key, fingerprint };
}
