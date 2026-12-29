import type { limits } from "./index.js";
import type { Request } from "./types.js";
import { synchronous } from "./synchronous.js";

export type SessionStatus = "cancelled" | "expired" | "timed_out" | "failed" | "completed" | "limited";
export interface SessionResult<T> {
  id: string;
  status: SessionStatus;
  result?: T;
  error?: unknown;
}
export interface SessionOptions<J, T> {
  gate: Pick<ReturnType<typeof limits>, "submit" | "subscribe">;
  capacity: number;
  timeoutMs: number;
  now?: () => number;
  request(job: J): Omit<Request, "signal">;
  execute(job: J, signal: AbortSignal, startedAt: number): Promise<T> | T;
  limited?(value: T): boolean;
  /** Synchronous persistence barriers. A throw prevents execution. */
  accept?(job: J): void;
  start?(job: J): void;
  /** Notifications are observational. They cannot retain a slot. */
  event?(job: J, phase: "accepted" | "queued" | "started"): void;
  finish?(job: J, outcome: SessionResult<T>, accepted: boolean): void;
}

function observe(notify: () => void) {
  try {
    void Promise.resolve(notify()).catch(() => {});
  } catch { /* Notifications cannot strand a ticket. */ }
}

/** One local admission queue backed by an existing limits gate.
 * Only expose the host's authorized projections of list and cancel. */
export function sessionQueue<D extends object, T>(options: SessionOptions<D & {id: string}, T>) {
  const { gate, capacity, timeoutMs, now = Date.now } = options;
  if (!Number.isSafeInteger(capacity) || capacity < 1 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
    throw RangeError("Invalid session limits");
  type Job = D & {id: string};
  const jobs = new Map<string, {job: Job; started: boolean; cancel(): void}>();
  function enqueue(details: D, {signal, until}: {signal?: AbortSignal; until?: number} = {}) {
    if (jobs.size >= capacity) return null;
    if (until !== undefined && !Number.isSafeInteger(until)) throw RangeError("Invalid queue deadline");
    const id = crypto.randomUUID();
    const job = {...details, id};
    let resolve!: (value: SessionResult<T>) => void;
    const promise = new Promise<SessionResult<T>>(done => { resolve = done; });
    const ticket = {id, promise};
    const controller = new AbortController();
    let accepted = false, finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    const entry = {job, started: false, cancel};
    function end(status: SessionStatus, value: {result?: T; error?: unknown} = {}) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      jobs.delete(id);
      const result = {id, status, ...value};
      if (unsubscribe) observe(unsubscribe);
      observe(() => options.finish?.(job, {...result}, accepted));
      resolve(result);
    }
    function event(phase: "accepted" | "queued" | "started") {
      observe(() => options.event?.(job, phase));
    }
    function cancel() {
      if (finished) return;
      controller.abort();
      if (!entry.started) end("cancelled");
    }
    function expire() {
      if (until === undefined || entry.started || finished) return;
      const left = until - now();
      if (left > 0) timer = setTimeout(expire, Math.min(left, 2147483647));
      else {
        controller.abort();
        end("expired");
      }
    }
    async function run(admitted: AbortSignal) {
      controller.signal.throwIfAborted();
      if (until !== undefined && now() >= until) {
        controller.abort();
        end("expired");
        controller.signal.throwIfAborted();
      }
      entry.started = true;
      clearTimeout(timer);
      const timeout = AbortSignal.timeout(timeoutMs);
      const active = AbortSignal.any([controller.signal, timeout, admitted]);
      const interrupted = () => controller.signal.aborted ? "cancelled" :
        timeout.aborted ? "timed_out" : admitted.aborted ? "cancelled" : undefined;
      try {
        active.throwIfAborted();
        synchronous(options.start?.(job));
        event("started");
        active.throwIfAborted();
        const result = await options.execute(job, active, now());
        const status = interrupted();
        if (status) {
          end(status, {result});
          active.throwIfAborted();
        }
        end(synchronous(options.limited?.(result)) === true ? "limited" : "completed", {result});
      } catch (error) {
        end(interrupted() ?? "failed", {error});
        throw error;
      }
    }
    jobs.set(id, entry);
    try {
      synchronous(options.accept?.(job));
      accepted = true;
      signal?.addEventListener("abort", cancel, {once: true});
      event("accepted");
      if (signal?.aborted) cancel();
      expire();
      if (!finished) {
        const work = gate.submit({...synchronous(options.request(job)), signal: controller.signal}, run);
        void work.result.catch(error => end(controller.signal.aborted ? "cancelled" : "failed", {error}));
        unsubscribe = gate.subscribe(change => {
          if (!finished && change.id === work.id && change.kind === "queued") event("queued");
        });
      }
    } catch (error) {
      end("failed", {error});
    }
    return ticket;
  }
  return {
    enqueue,
    list: (allow: (job: Job) => boolean) => [...jobs.values()]
      .filter(({job}) => synchronous(allow(job)) === true)
      .map(({job, started}) => ({id: job.id, queued: !started})),
    cancel(allow: (job: Job) => boolean) {
      for (const entry of jobs.values()) if (synchronous(allow(entry.job)) === true) {
        entry.cancel();
        return true;
      }
      return false;
    },
  };
}
