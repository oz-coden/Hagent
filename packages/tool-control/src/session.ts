import { canonical, json } from "./policy.js";

export interface WriteOperation<T> {
  /** A trusted operation family, also used for blocking uncertain outcomes. */
  family: string;
  /** Host-normalized, JSON-compatible arguments. */
  identity: unknown;
  /** Operations sharing a lane are serialized in submission order. */
  lane?: string;
  execute(): Promise<T> | T;
  unknown(error: unknown): T;
  classify(value: T): "retain" | "retry" | "block";
  onSkip?(reason: "duplicate" | "blocked"): void;
}

/** One trusted session and audience only. Does not replace per-call authorization
 * or durable control across processes. Failed classification blocks the family. */
export function sessionWrites<T>(signal: AbortSignal) {
  const pending = new Map<string, Promise<T>>();
  const lanes = new Map<string, Promise<void>>();
  const blocked = new Map<string, Promise<T>>();
  let attempted = false;
  async function run(op: WriteOperation<T>): Promise<T> {
    signal.throwIfAborted();
    attempted = true;
    const { family, lane } = op;
    const key = canonical([family, JSON.parse(json(op.identity))]);
    const previous = pending.get(key);
    if (previous) {
      const value = await previous;
      signal.throwIfAborted();
      op.onSkip?.("duplicate");
      return value;
    }
    const ready = lane === undefined ? undefined : lanes.get(lane);
    const task: Promise<T> = Promise.resolve(ready).then(async () => {
      signal.throwIfAborted();
      const stopped = blocked.get(family);
      if (stopped) {
        op.onSkip?.("blocked");
        return stopped;
      }
      let value: T;
      try {
        value = await op.execute();
      } catch (error) {
        blocked.set(family, task);
        signal.throwIfAborted();
        return op.unknown(error);
      }
      let outcome;
      try {
        outcome = op.classify(value);
      } catch (error) {
        blocked.set(family, task);
        throw error;
      }
      if (outcome === "retry") pending.delete(key);
      else if (outcome !== "retain") blocked.set(family, task);
      return value;
    });
    pending.set(key, task);
    if (lane !== undefined) lanes.set(lane, task.then(() => {}, () => {}));
    return task;
  }
  return { run, hasAttempted: () => attempted };
}

export interface BatchLimits {
  calls: number;
  batch: number;
  parallel: number;
  outputChars: number;
  perResultChars: number;
  previewChars?: number;
}

function encode(value: unknown, size: number, preview: number) {
  const raw = JSON.stringify(value ?? null);
  if (raw.length <= size) return raw;
  if (preview > 0 && size > 50) {
    const text = raw.slice(0, Math.min(preview, Math.floor((size - 50) / 6)));
    const result = JSON.stringify({ truncated: true, preview: text });
    if (text && result.length <= size) return result;
  }
  const marker = JSON.stringify({ truncated: true });
  return marker.length <= size ? marker : "";
}

/** Reserve calls before dispatch and allocate serialized output in input order.
 * Share one instance across sequential rounds and model fallbacks. */
export function toolBatches(options: BatchLimits) {
  const { calls, batch, parallel, outputChars, perResultChars, previewChars = 0 } = options;
  for (const n of [calls, batch, parallel, outputChars, perResultChars, previewChars])
    if (!Number.isSafeInteger(n) || n < 0) throw RangeError("Invalid batch limit");
  if (!parallel) throw RangeError("Invalid parallelism");
  let used = 0, chars = 0, busy = false;
  const available = () => used < calls && chars < outputChars && batch > 0;
  async function run<C, R>(input: readonly C[], signal: AbortSignal, handlers: {
    execute(call: C): Promise<R> | R;
    denied(call: C): R;
    failed(call: C, error: unknown): R;
  }) {
    if (busy) throw Error("Concurrent tool batch");
    signal.throwIfAborted();
    busy = true;
    try {
      const list = [...input];
      const count = available() ? Math.min(list.length, batch, calls - used) : 0;
      used += count;
      const results: { call: C; value: R; content: string }[] = [];
      for (let i = 0; i < list.length; i += parallel) {
        signal.throwIfAborted();
        const block = list.slice(i, i + parallel);
        const outcomes = await Promise.allSettled(block.map(async (call, j) => {
          signal.throwIfAborted();
          return i + j < count ? handlers.execute(call) : handlers.denied(call);
        }));
        for (const [j, outcome] of outcomes.entries()) {
          signal.throwIfAborted();
          const call = block[j]!;
          const value = outcome.status === "fulfilled" ? outcome.value : handlers.failed(call, outcome.reason);
          const content = encode(value, Math.min(perResultChars, outputChars - chars), previewChars);
          chars += content.length;
          results.push({ call, value, content });
        }
      }
      return results;
    } finally {
      busy = false;
    }
  }
  return { available, run };
}
