import { notifyMeasurement, type Observer } from "./measure.js";
import type { ToolDefinition, ToolContext, Fields } from "./index.js";

export interface Tool<
  I extends object = Fields,
  O = string,
> extends ToolDefinition {
  execute(args: I, context: ToolContext): O | Promise<O>;
  outputSchema?: Fields;
  toModel?(value: O): string;
  timeoutMs?: number;
  cacheable?: boolean;
  sideEffect?: "read" | "idempotent" | "non-idempotent" | "unknown";
  progressLabel?: string;
  concurrencyKey?: string;
}
export function defineTool<I extends object, O>(tool: Tool<I, O>): Tool<I, O> {
  return tool;
}

export type ToolFailure = {
  code: string;
  message: string;
  retryable?: boolean;
  outcome?: "unknown" | "not-executed";
};
export type ToolResult<T> =
  { ok: true; value: T } | { ok: false; error: ToolFailure };
// Separate installs share the public failure contract, not a constructor.
const brand = Symbol.for("@hagent/core/ToolError/v1");
/** Only explicitly public fields may cross the model boundary. */
export class ToolError extends Error {
  constructor(readonly failure: ToolFailure) {
    super(failure.message);
    Object.defineProperty(this, brand, { value: true });
  }
}
export function isToolError(error: unknown): error is ToolError {
  if (!(error instanceof Error) || Reflect.get(error, brand) !== true)
    return false;
  const detail = (error as ToolError).failure;
  return (
    !!detail &&
    typeof detail.code === "string" &&
    typeof detail.message === "string" &&
    (detail.retryable === undefined || typeof detail.retryable === "boolean") &&
    (detail.outcome === undefined ||
      detail.outcome === "unknown" ||
      detail.outcome === "not-executed")
  );
}
export function failure(error: unknown): ToolResult<never> & { ok: false } {
  if (isToolError(error)) {
    const { code, message, retryable, outcome } = error.failure;
    return {
      ok: false,
      error: {
        code,
        message,
        ...(retryable !== undefined && { retryable }),
        ...(outcome && { outcome }),
      },
    };
  }
  return {
    ok: false,
    error: { code: "TOOL_FAILED", message: "Tool failed", outcome: "unknown" },
  };
}

export async function perform<I extends object, O>(
  tool: Tool<I, O>,
  args: I,
  context: ToolContext,
  check?: (value: unknown) => boolean,
  observer?: Observer,
  onDispatch?: () => void,
): Promise<O> {
  let started = false,
    completed = false;
  const controller = new AbortController();
  const signal = AbortSignal.any([context.signal, controller.signal]);
  let timer: NodeJS.Timeout | undefined;
  let abort: () => void = () => {};
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    if (tool.timeoutMs !== undefined)
      timer = setTimeout(
        () =>
          controller.abort(
            new ToolError({
              code: "TIMEOUT",
              message: "Tool timed out",
              outcome: "unknown",
            }),
          ),
        tool.timeoutMs,
      );
    const value = await Promise.race([
      stopped,
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        onDispatch?.();
        started = true;
        return tool.execute(args, { ...context, signal });
      }),
    ]);
    signal.throwIfAborted();
    if (check && !check(value))
      throw new ToolError({
        code: "INVALID_OUTPUT",
        message: "Invalid tool output",
        outcome: "unknown",
      });
    completed = true;
    return value;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    if (started)
      notifyMeasurement(observer, {
        kind: "tool",
        name: tool.name,
        status: completed
          ? "completed"
          : context.signal.aborted
            ? "cancelled"
            : "failed",
      });
  }
}
export function render(tool: Tool<any, any>, value: unknown): string {
  if (tool.toModel) {
    const text = tool.toModel(value);
    if (typeof text !== "string") throw Error("Expected text");
    return text;
  }
  if (typeof value === "string") return value;
  return JSON.stringify(value, (_, v) => {
    if (
      typeof v === "undefined" ||
      typeof v === "function" ||
      typeof v === "symbol" ||
      (typeof v === "number" && !Number.isFinite(v)) ||
      (v &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        Object.getPrototypeOf(v) !== Object.prototype &&
        Object.getPrototypeOf(v) !== null)
    )
      throw Error("Expected JSON");
    return v;
  });
}
