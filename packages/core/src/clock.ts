import { Stop } from "./guard.js";

// A timed-out promise may still own its lane. Keep its lease separately
// from the result delivered to the caller.
export class Clock {
  controller = new AbortController();
  signal = this.controller.signal;
  private timer?: ReturnType<typeof setTimeout>;
  private end = Infinity;
  private parent: AbortSignal | undefined;
  private relay = () =>
    this.cancel(
      this.parent?.reason instanceof Stop
        ? this.parent.reason
        : new Stop("cancelled", "cancelled"),
    );
  constructor(
    readonly busy: Set<Promise<unknown>>,
    parent?: AbortSignal,
    ms = Infinity,
  ) {
    this.parent = parent;
    this.reset(ms);
    if (parent?.aborted) this.relay();
    else parent?.addEventListener("abort", this.relay, { once: true });
  }
  reset(ms: number) {
    clearTimeout(this.timer);
    this.end = performance.now() + ms;
    const tick = () => {
      if (this.left <= 0) this.cancel();
      else if (Number.isFinite(this.left))
        this.timer = setTimeout(
          tick,
          Math.min(2147483647, Math.ceil(this.left)),
        );
    };
    tick();
  }
  get left() {
    return this.end - performance.now();
  }
  cancel(reason = new Stop("cancelled", "cancelled")) {
    this.controller.abort(
      this.left <= 0 ? new Stop("timeout", "timeout") : reason,
    );
  }
  check() {
    if (this.left <= 0) this.cancel();
    this.signal.throwIfAborted();
  }
  async wait<T>(work: () => Promise<T>): Promise<T> {
    this.check();
    const promise = Promise.resolve(work());
    this.busy.add(promise);
    const done = () => this.busy.delete(promise);
    promise.then(done, done);
    let stop: () => void;
    try {
      return await new Promise<T>((resolve, reject) => {
        stop = () => reject(this.signal.reason);
        promise.then(resolve, reject);
        if (this.signal.aborted) stop();
        else this.signal.addEventListener("abort", stop, { once: true });
      }).then((v) => {
        this.check();
        return v;
      });
    } finally {
      this.signal.removeEventListener("abort", stop!);
    }
  }
  close() {
    clearTimeout(this.timer);
    this.parent?.removeEventListener("abort", this.relay);
  }
}
export async function settle<T>(clock: Clock, work: () => Promise<T>) {
  const cleanup = new Clock(clock.busy, undefined, 5000);
  try {
    return await cleanup.wait(work);
  } catch {
    throw new Stop("record", "pending");
  } finally {
    cleanup.close();
  }
}
export function observer<T>(fn: (v: T) => void) {
  let waiting = 0;
  return (v: T) => {
    if (waiting >= 64) return;
    waiting++;
    queueMicrotask(() => {
      Promise.resolve()
        .then(() => fn(v))
        .catch(() => {})
        .finally(() => waiting--);
    });
  };
}
