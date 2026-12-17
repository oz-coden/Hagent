import { Cron } from "croner";

export interface Schedule {
  type: string;
  data?: unknown;
  at?: number;
  after?: number;
  every?: number;
  cron?: string;
  timezone?: string;
  startAt?: number;
  endAt?: number;
  count?: number;
  overlap?: "skip" | "parallel" | "queue" | "coalesce";
  missed?: "latest" | "all" | "skip";
  gracePeriod?: number;
}
export interface Execution {
  id: string;
  taskId: string;
  scheduledAt: number;
  startedAt?: number;
  finishedAt?: number;
  status:
    | "started"
    | "completed"
    | "cancelled"
    | "skipped"
    | "failed"
    | "interrupted";
  error?: string;
  output?: unknown;
  skippedCount?: number;
}
export interface Job {
  id: string;
  spec: Schedule;
  next: number | null;
  occurrences: number;
  state: "active" | "paused" | "cancelled" | "done";
  pending: number[];
  catchUp?: number;
  running: Execution[];
  history: Execution[];
}
export interface Store {
  values(): Iterable<Job>;
  set(id: string, job: Job): unknown;
  delete(id: string): unknown;
}
export interface Settings {
  store?: Store;
  now?: () => number;
  historyLimit?: number;
  retention?: number;
  saveOutput?: boolean;
  onEvent?: (event: Execution) => unknown;
  onError?: (error: unknown) => void;
}
type Handler = (
  event: Execution & { data: unknown; signal: AbortSignal },
) => unknown;
function positive(n: number, min = 0) {
  if (!Number.isSafeInteger(n) || n < min || n > 8640000000000000)
    throw Error("Invalid time or count");
  return n;
}
function calendar(s: Schedule) {
  if (!s.cron || s.cron.trim().split(/\s+/).length !== 5)
    throw Error("Expected five cron fields");
  const timezone = s.timezone ?? "UTC";
  new Intl.DateTimeFormat("en", { timeZone: timezone });
  return new Cron(s.cron, { timezone, paused: true });
}
function next(s: Schedule, from: number, initial = false): number | null {
  let time: number | undefined;
  if (s.cron)
    time = calendar(s)
      .nextRun(new Date(initial ? (s.startAt ?? from) - 1 : from))
      ?.getTime();
  else if (s.every)
    time = initial && s.startAt !== undefined ? s.startAt : from + s.every;
  else if (initial) time = s.at ?? from + s.after!;
  if (time === undefined || time > (s.endAt ?? 8640000000000000)) return null;
  return positive(time);
}
function create(
  spec: Schedule,
  now: number,
  id: string = crypto.randomUUID(),
): Job {
  const s = structuredClone(spec);
  if (
    !s.type.trim() ||
    [s.at, s.after, s.every, s.cron].filter((v) => v !== undefined).length !== 1
  )
    throw Error("Expected exactly one trigger");
  for (const n of [s.at, s.after, s.startAt, s.endAt, s.gracePeriod])
    if (n !== undefined) positive(n);
  if (s.every !== undefined) positive(s.every, 1);
  if (s.count !== undefined) positive(s.count, 1);
  if (s.cron !== undefined) calendar(s);
  if (
    !["skip", "queue", "coalesce", "parallel"].includes(s.overlap ?? "skip") ||
    !["latest", "all", "skip"].includes(s.missed ?? "latest")
  )
    throw Error("Invalid policy");
  const due = next(s, now, true);
  if (due === null) throw Error("No future occurrence in range");
  return {
    id,
    spec: s,
    next: due,
    occurrences: 0,
    state: "active",
    pending: [],
    running: [],
    history: [],
  };
}

/** A single writer owns the store. Register handlers before start(). */
export function scheduler(options: Settings = {}) {
  const store = options.store ?? new Map<string, Job>(),
    now = options.now ?? Date.now;
  const limit = positive(options.historyLimit ?? 100);
  if (options.retention !== undefined) positive(options.retention);
  const jobs = new Map<string, Job>(),
    handlers = new Map<string, Handler>(),
    controllers = new Map<string, AbortController>();
  const active = new Set<Promise<void>>();
  let timer: ReturnType<typeof setTimeout> | undefined,
    started = false,
    stopped = false;
  function report(error: unknown) {
    try {
      void Promise.resolve(options.onError?.(error)).catch(() => {});
    } catch {
      /* observers cannot change execution state */
    }
  }
  function emit(e: Execution) {
    const copy = structuredClone(e);
    queueMicrotask(() => {
      Promise.resolve()
        .then(() => options.onEvent?.(copy))
        .catch(report);
    });
  }
  function prune(j: Job) {
    if (options.retention !== undefined)
      j.history = j.history.filter(
        (e) => e.finishedAt! >= now() - options.retention!,
      );
    j.history.splice(0, Math.max(0, j.history.length - limit));
  }
  function save(j: Job) {
    prune(j);
    try {
      store.set(j.id, structuredClone(j));
      jobs.set(j.id, j);
    } catch (error) {
      stopped = true;
      clearTimeout(timer);
      throw error;
    }
  }
  function record(j: Job, e: Execution) {
    e.finishedAt = now();
    j.history.push(e);
  }
  function get(id: string) {
    const j = jobs.get(id);
    if (!j) throw Error("Unknown job");
    prune(j);
    return j;
  }
  function arm() {
    clearTimeout(timer);
    if (!started || stopped) return;
    let due = Infinity;
    for (const j of jobs.values())
      if (j.state === "active" && j.next !== null) due = Math.min(due, j.next);
    if (Number.isFinite(due))
      timer = setTimeout(
        () => {
          try {
            tick();
          } catch (error) {
            stopped = true;
            report(error);
          }
        },
        Math.min(2147483647, Math.max(0, due - now())),
      );
  }
  function exhausted(j: Job) {
    return j.next === null && !j.pending.length && !j.running.length;
  }
  function launch(j: Job, e: Execution) {
    const controller = new AbortController();
    controllers.set(e.id, controller);
    const work = Promise.resolve()
      .then(async () => {
        try {
          controller.signal.throwIfAborted();
          const fn = handlers.get(j.spec.type);
          if (!fn) throw Error("Unregistered handler: " + j.spec.type);
          const value = await fn({
            ...structuredClone(e),
            signal: controller.signal,
            data: structuredClone(j.spec.data),
          });
          if (options.saveOutput && value !== undefined) {
            try {
              e.output = JSON.parse(JSON.stringify(value));
            } catch (error) {
              report(error);
            }
          }
          e.status = "completed";
        } catch (error) {
          e.status = "failed";
          e.error = error instanceof Error ? error.message : String(error);
        }
        if (controller.signal.aborted) e.status = "cancelled";
        controllers.delete(e.id);
        j.running.splice(j.running.indexOf(e), 1);
        record(j, e);
        if (j.state === "active" && exhausted(j)) j.state = "done";
        save(j);
        emit(e);
        if (!stopped) {
          drain(j);
          arm();
        }
      })
      .catch(report);
    active.add(work);
    void work.finally(() => active.delete(work));
  }
  function drain(j: Job) {
    if (j.state !== "active") return;
    const events: Execution[] = [];
    while (j.pending.length) {
      const policy = j.catchUp ? "queue" : (j.spec.overlap ?? "skip");
      if (j.running.length && policy === "queue") break;
      if (j.running.length && policy === "coalesce" && j.pending.length === 1)
        break;
      if (j.catchUp) j.catchUp--;
      const e: Execution = {
        id: crypto.randomUUID(),
        taskId: j.id,
        scheduledAt: j.pending.shift()!,
        status: "started",
      };
      const start = now();
      if (
        (j.running.length && policy !== "parallel") ||
        start - e.scheduledAt > (j.spec.gracePeriod ?? Infinity)
      ) {
        e.status = "skipped";
        record(j, e);
      } else {
        e.startedAt = start;
        j.running.push(e);
      }
      events.push(e);
    }
    if (exhausted(j)) j.state = "done";
    save(j);
    for (const e of events) {
      emit(e);
      if (e.status === "started") launch(j, e);
    }
  }
  function tick(recovery = false, only?: string) {
    if (stopped) throw Error("Stopped");
    const time = now();
    for (const j of jobs.values()) {
      if (only && j.id !== only) continue;
      if (
        j.state !== "active" ||
        (!j.pending.length && (j.next === null || j.next > time))
      )
        continue;
      const s = j.spec;
      const policy =
        recovery && (s.every || s.cron) ? (s.missed ?? "latest") : "all";
      const skipped: Execution[] = [];
      // Jump over stale fixed intervals without allocating one event per millisecond.
      if (s.every && j.next !== null && policy !== "all") {
        const last = Math.min(time, s.endAt ?? Infinity);
        const steps = Math.min(
          Math.floor((last - j.next) / s.every),
          (s.count ?? Infinity) - j.occurrences - 1,
        );
        if (steps > 1000) {
          const e: Execution = {
            id: crypto.randomUUID(),
            taskId: j.id,
            scheduledAt: j.next,
            status: "skipped",
            skippedCount: steps,
          };
          record(j, e);
          skipped.push(e);
          j.next += steps * s.every;
          j.occurrences += steps;
        }
      }
      const before = j.pending.length;
      while (j.next !== null && j.next <= time) {
        const at: number = j.next;
        j.next = ++j.occurrences === (s.count ?? Infinity) ? null : next(s, at);
        if (
          time - at > (s.gracePeriod ?? Infinity) ||
          (at < time &&
            (policy === "skip" ||
              (policy === "latest" && j.next !== null && j.next <= time)))
        ) {
          const e: Execution = {
            id: crypto.randomUUID(),
            taskId: j.id,
            scheduledAt: at,
            status: "skipped",
          };
          record(j, e);
          skipped.push(e);
        } else j.pending.push(at);
      }
      if (
        recovery &&
        policy === "all" &&
        j.pending.length > before &&
        s.overlap !== "parallel"
      )
        j.catchUp = j.pending.length;
      drain(j);
      skipped.forEach(emit);
    }
    arm();
  }
  for (const stored of store.values()) {
    const j = structuredClone(stored);
    const interrupted = j.running.splice(0);
    for (const e of interrupted) {
      e.status = "interrupted";
      record(j, e);
    }
    if (exhausted(j) && j.state === "active") j.state = "done";
    if (interrupted.length || j.state !== stored.state) save(j);
    else jobs.set(j.id, j);
    interrupted.forEach(emit);
  }
  return {
    register(type: string, fn: Handler) {
      if (handlers.has(type)) throw Error("Duplicate handler");
      handlers.set(type, fn);
    },
    schedule(spec: Schedule) {
      if (stopped) throw Error("Stopped");
      const j = create(spec, now());
      save(j);
      arm();
      return j.id;
    },
    get: (id: string) => structuredClone(get(id)),
    list: (filter?: (job: Job) => boolean) =>
      [...jobs.keys()]
        .map((id) => structuredClone(get(id)))
        .filter(filter ?? (() => true)),
    history: (id: string) => structuredClone(get(id).history),
    update(id: string, spec: Schedule) {
      const old = get(id);
      if (old.running.length || old.pending.length) throw Error("Busy");
      const j = create(spec, now(), id);
      j.history = old.history;
      if (old.state === "paused") j.state = "paused";
      save(j);
      arm();
    },
    pause(id: string) {
      const j = get(id);
      if (j.state !== "active") return false;
      j.state = "paused";
      save(j);
      arm();
      return true;
    },
    resume(id: string) {
      if (stopped) throw Error("Stopped");
      const j = get(id);
      if (j.state !== "paused") return false;
      // A final occurrence may finish while the job is paused.
      j.state = exhausted(j) ? "done" : "active";
      save(j);
      tick(true, j.id);
      return true;
    },
    runNow(id: string) {
      const j = get(id);
      if (stopped || j.state === "cancelled") throw Error("Inactive");
      if (j.state === "paused") {
        // Manual execution must never consume pending occurrences or grant resume.
        if (j.running.length) throw Error("Busy");
        const at = now();
        const event: Execution = {
          id: crypto.randomUUID(),
          taskId: id,
          scheduledAt: at,
          startedAt: at,
          status: "started",
        };
        j.running.push(event);
        save(j);
        emit(event);
        launch(j, event);
        return;
      }
      j.state = "active";
      j.pending.push(now());
      drain(j);
      arm();
    },
    cancel(id: string) {
      const j = get(id);
      if (j.state === "cancelled" || j.state === "done") return false;
      const due = j.pending[0] ?? j.next;
      j.state = "cancelled";
      j.next = null;
      j.pending = [];
      if (due !== null) {
        const event: Execution = {
          id: crypto.randomUUID(),
          taskId: id,
          scheduledAt: due,
          status: "cancelled",
        };
        record(j, event);
        save(j);
        emit(event);
      } else save(j);
      for (const e of j.running) controllers.get(e.id)?.abort();
      arm();
      return true;
    },
    delete(id: string) {
      if (get(id).running.length) throw Error("Busy");
      store.delete(id);
      jobs.delete(id);
      arm();
    },
    tick,
    start() {
      if (!started) {
        started = true;
        tick(true);
      }
    },
    async idle() {
      while (active.size) await Promise.all(active);
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await Promise.all(active);
    },
  };
}
