import { isDeepStrictEqual } from "node:util";
import { ToolError, defineTool } from "@hargeness/core";

export type Json =
  null | boolean | string | number | Json[] | { [key: string]: Json };
export interface Output {
  value: Json;
  logs: string[];
}
export interface Request {
  code: string;
  signal: AbortSignal;
  program?: { input: Json; call(method: string, args: Json[]): Promise<Json> };
}
/** The host supplies the isolation boundary. Each execution must use a fresh environment. */
export interface Runtime {
  execute(request: Request): Promise<Output>;
}
export interface Limits {
  signal?: AbortSignal;
  timeoutMs?: number;
}
export function reject(code: string, message: string): never {
  throw new ToolError({ code, message, outcome: "unknown" });
}
export function json(value: unknown, max = 65536): Json {
  const raw = JSON.stringify(value);
  if (raw === undefined || Buffer.byteLength(raw) > max)
    reject("INVALID_DATA", "Invalid or oversized JSON");
  const copy = JSON.parse(raw);
  if (!isDeepStrictEqual(copy, value))
    reject("INVALID_DATA", "Expected JSON data");
  return copy;
}
export function source(code: string) {
  if (typeof code !== "string" || !code.trim() || code.length > 10000)
    reject("INVALID_SOURCE", "Expected 1–10000 characters");
  return code;
}
export function output(result: Output): Output {
  if (
    !Array.isArray(result.logs) ||
    result.logs.some((line) => typeof line !== "string")
  )
    reject("INVALID_RESULT", "Invalid runtime output");
  json(result.logs, 12000);
  return { value: json(result.value), logs: [...result.logs] };
}
export async function bounded<T>(
  limits: Limits,
  defaultMs: number,
  execute: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ms = limits.timeoutMs ?? defaultMs;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2147483647)
    throw RangeError("Invalid execution timeout");
  const local = new AbortController();
  const signal = limits.signal
    ? AbortSignal.any([local.signal, limits.signal])
    : local.signal;
  signal.throwIfAborted();
  const timer = setTimeout(
    () =>
      local.abort(
        new ToolError({
          code: "TIMEOUT",
          message: "Sandbox deadline exceeded",
          outcome: "unknown",
        }),
      ),
    ms,
  );
  let abort: () => void;
  const cancelled = new Promise<never>((_, fail) => {
    abort = () => fail(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const value = await Promise.race([cancelled, execute(signal)]);
    signal.throwIfAborted();
    return value;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort!);
    local.abort();
  }
}
export function execute(runtime: Runtime, code: string, limits: Limits = {}) {
  return bounded(limits, 11000, async (signal) =>
    output(await runtime.execute({ code: source(code), signal })),
  );
}
export function sandboxTool(runtime: Runtime, timeoutMs = 11000) {
  return defineTool<{ code: string }, Output>({
    name: "execute_code",
    description:
      "Execute code in a fresh host-provided sandbox without Program APIs.",
    sideEffect: "unknown",
    cacheable: false,
    timeoutMs,
    parameters: {
      type: "object",
      properties: { code: { type: "string", minLength: 1, maxLength: 10000 } },
      required: ["code"],
      additionalProperties: false,
    },
    execute: ({ code }, { signal }) =>
      execute(runtime, code, { signal, timeoutMs }),
  });
}
