import { setTimeout as sleep } from "node:timers/promises";
export interface Candidate<I, O> {
  id: string;
  run(input: I, signal: AbortSignal): O | Promise<O>;
}
export interface Decision {
  /** Only explicit opt-in permits another candidate. */
  next: boolean;
  reason: string;
  /** Service-wide cooldown. Omit for a caller-specific rejection. */
  unavailableUntil?: number;
  /** Caller-specific availability estimate. */
  retryAt?: number;
}
export interface Attempt {
  id: string;
  reason: string;
  retryAt?: number;
}
export class FallbackError extends Error {
  readonly retryAt?: number;
  constructor(
    readonly attempts: readonly Attempt[],
    options?: ErrorOptions,
  ) {
    super("No candidate succeeded", options);
    this.name = "FallbackError";
    const times = attempts.flatMap((a) =>
      a.retryAt === undefined ? [] : [a.retryAt],
    );
    if (times.length) this.retryAt = Math.min(...times);
  }
}
export interface FallbackOptions<I> {
  strategy?:
    | "priority"
    | "round-robin"
    | ((available: readonly string[], input: I) => readonly string[]);
  decide?: (error: unknown, id: string, input: I) => Decision;
  now?: () => number;
}
function timestamp(n: number) {
  if (!Number.isSafeInteger(n) || n < 0)
    throw RangeError("Invalid availability time");
  return n;
}
export function retryAfter(
  header: string | null,
  now = Date.now(),
): number | undefined {
  const value = header?.trim();
  if (!value) return;
  const t = /^\d+$/.test(value)
    ? now + Number(value) * 1000
    : /^[A-Za-z]{3,9},?\s/.test(value)
      ? Date.parse(value)
      : NaN;
  return Number.isSafeInteger(t) && t >= now ? t : undefined;
}
export function createFallback<I, O>(
  candidates: readonly Candidate<I, O>[],
  options: FallbackOptions<I> = {},
) {
  const entries = new Map<
    string,
    { candidate: Candidate<I, O>; disabled: boolean; until: number }
  >();
  for (const candidate of candidates) {
    if (!candidate.id.trim() || entries.has(candidate.id))
      throw Error("Invalid or duplicate candidate");
    entries.set(candidate.id, { candidate, disabled: false, until: 0 });
  }
  const ids = [...entries.keys()];
  if (!ids.length) throw Error("Expected candidates");
  const { strategy = "priority", now = Date.now } = options;
  let cursor = 0;
  function get(id: string) {
    const entry = entries.get(id);
    if (!entry) throw Error("Unknown candidate");
    return entry;
  }
  function defer(id: string, until: number) {
    const e = get(id);
    e.until = Math.max(e.until, timestamp(until));
  }
  async function run(
    input: I,
    signal = new AbortController().signal,
  ): Promise<O> {
    signal.throwIfAborted();
    const attempts: Attempt[] = [];
    const ordered =
      strategy === "round-robin"
        ? [...ids.slice(cursor), ...ids.slice(0, cursor)]
        : ids;
    function available(id: string) {
      const e = get(id);
      if (e.disabled) attempts.push({ id, reason: "disabled" });
      else if (e.until > now())
        attempts.push({ id, reason: "cooldown", retryAt: e.until });
      else return true;
      return false;
    }
    const eligible = ordered.filter(available);
    const plan =
      typeof strategy === "function" && eligible.length
        ? [...strategy([...eligible], input)]
        : eligible;
    if (
      new Set(plan).size !== plan.length ||
      plan.some((id) => !eligible.includes(id))
    )
      throw Error("Invalid candidate order");
    for (const id of eligible)
      if (!plan.includes(id)) attempts.push({ id, reason: "excluded" });
    if (strategy === "round-robin" && plan.length)
      cursor = (ids.indexOf(plan[0]!) + 1) % ids.length;
    for (const id of plan) {
      signal.throwIfAborted();
      if (!available(id)) continue;
      try {
        const value = await get(id).candidate.run(input, signal);
        signal.throwIfAborted();
        return value;
      } catch (error) {
        signal.throwIfAborted();
        if (!options.decide) throw error;
        const decision = options.decide(error, id, input);
        signal.throwIfAborted();
        if (decision.unavailableUntil !== undefined)
          defer(id, decision.unavailableUntil);
        const retryAt = decision.retryAt ?? decision.unavailableUntil;
        attempts.push({
          id,
          reason: decision.reason,
          ...(retryAt !== undefined && { retryAt: timestamp(retryAt) }),
        });
        if (decision.next !== true)
          throw new FallbackError(attempts, { cause: error });
      }
    }
    throw new FallbackError(attempts);
  }
  return {
    run,
    defer,
    disable(id: string) {
      get(id).disabled = true;
    },
    enable(id: string) {
      const e = get(id);
      e.disabled = false;
      e.until = 0;
    },
    status() {
      return ids.map((id) => {
        const { disabled, until } = get(id);
        return { id, disabled, until };
      });
    },
  };
}


/** Each execution owns its own route state, even for repeated model IDs. */
export async function runCandidates<M, T>(models: readonly M[], signal: AbortSignal, policy: {
  run(model: M, index: number): Promise<T> | T;
  next(error: unknown): boolean;
  reason(error: unknown): string;
  switching?(from: M, to: M, error: unknown): void;
}) {
  let failure: unknown, failed = false;
  const route = createFallback(models.map((model, index) => ({
    id: String(index),
    run() {
      if (index) policy.switching?.(models[index - 1]!, model, failure);
      signal.throwIfAborted();
      return policy.run(model, index);
    },
  })), {decide(error) {
    failure = error;
    failed = true;
    return {next: policy.next(error), reason: policy.reason(error)};
  }});
  try { return await route.run(null, signal); }
  catch (error) {
    signal.throwIfAborted();
    throw failed ? failure : error;
  }
}

export async function retryRequest<T>(options: {
  retries: number;
  signal: AbortSignal;
  delay(error: unknown, attempt: number): number | undefined;
  run(attempt: number, preventRetry: () => void): Promise<T> | T;
}) {
  const {signal, retries} = options;
  if (!Number.isSafeInteger(retries) || retries < 0) throw RangeError("Invalid retry count");
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let stopped = false;
    try {
      const result = await options.run(attempt, () => { stopped = true; });
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      if (stopped || attempt >= retries) throw error;
      const ms = options.delay(error, attempt);
      signal.throwIfAborted();
      if (ms === undefined) throw error;
      if (!Number.isSafeInteger(ms) || ms < 0 || ms > 2147483647) throw RangeError("Invalid retry delay");
      if (ms) await sleep(ms, undefined, {signal}).catch(e => { signal.throwIfAborted(); throw e; });
    }
  }
}
