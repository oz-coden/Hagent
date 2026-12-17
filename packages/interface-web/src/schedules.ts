import {
  scheduler,
  type Store,
  type Schedule,
  type Job,
} from "@hagent/scheduler";
import type { WebAuth } from "./tasks.js";

export interface Reservation {
  userId: string | undefined;
  key: string;
  kind: "notify" | "agent";
  text: string;
}
export interface WebSchedules {
  /** Dedicated store. Use separate storage from turn wake timers. */
  store?: Store;
  /** Opt in to retaining text results per job. No raw errors are exposed. */
  resultLimit?: number;
  allowed(
    userId: string | undefined,
  ): Partial<Record<Reservation["kind"], string>>;
  parse?(
    userId: string | undefined,
    text: string,
    timezone: string,
  ): Promise<
    Partial<
      Pick<Schedule, "at" | "every" | "cron" | "timezone"> &
        Pick<Reservation, "kind" | "text">
    >
  >;
  validate?(userId: string | undefined, spec: Schedule): boolean;
  execute(
    input: Reservation & { signal: AbortSignal; scheduledAt: number },
  ): Promise<void | string> | void | string;
}
export function webSchedules(
  config: WebSchedules,
  auth?: WebAuth,
  onError?: (error: unknown) => void,
  changed?: (owner?: string) => void,
) {
  function available(userId: string | undefined) {
    if (auth ? !userId || !auth.canUse(userId) : userId !== undefined) return;
    const kinds = config.allowed(userId);
    if (kinds.notify || kinds.agent)
      return { kinds, persistent: !!config.store, parse: !!config.parse };
  }
  const store = config.store ?? new Map<string, Job>();
  function createClock() {
    const clock = scheduler({
      store,
      ...(config.resultLimit && {
        historyLimit: config.resultLimit,
        saveOutput: true,
        onEvent(event: import("@hagent/scheduler").Execution) {
          if (!["completed", "failed", "interrupted"].includes(event.status)) return;
          let job: Job;
          try { job = clock.get(event.taskId); } catch { return; }
          if (!job || job.spec.type !== "web") return;
          const item = job.spec.data as Reservation;
          if (available(item.userId)?.kinds[item.kind]) changed?.(item.userId);
        },
      }),
      onError: (e) => onError?.(e),
    });
    clock.register("web", async ({ data, signal, scheduledAt }) => {
      const item = data as Reservation;
      if (!available(item.userId)?.kinds[item.kind])
        throw Error("Reservation unavailable");
      const result = await config.execute({ ...item, userId: item.userId, signal, scheduledAt });
      return config.resultLimit && typeof result === "string" ? result : undefined;
    });
    return clock;
  }
  let clock = createClock();
  const owned = (id: string | undefined) =>
    clock.list(
      (j) =>
        j.spec.type === "web" && (j.spec.data as Reservation).userId === id,
    );
  function remove(j: Job) {
    clock.cancel(j.id);
    clock.delete(j.id);
  }
  return {
    available,
    busy: () => clock.list(j => j.running.length > 0).length > 0,
    start: () => clock.start(),
    stop: () => clock.stop(),
    // Called only when idle. stop clears the timer synchronously. Reopening
    // from the same store applies the usual missed-occurrence policy.
    suspend() {
      void clock.stop();
      return () => {
        clock = createClock();
        clock.start();
      };
    },
    purge(id: string) {
      for (const j of owned(id)) remove(j);
    },
    handle(userId: string | undefined, b: Record<string, unknown>) {
      const policy = available(userId);
      if (!policy) throw Error();
      if (
        b.op === "parse" &&
        config.parse &&
        typeof b.text === "string" &&
        typeof b.timezone === "string"
      ) {
        return config.parse(userId, b.text, b.timezone);
      }
      const jobs = owned(userId);
      const job = jobs.find((j) => j.id === b.id);
      if (b.op === "results") {
        if (!job || !config.resultLimit || !policy.kinds[(job.spec.data as Reservation).kind]) throw Error();
        return { results: job.history.slice(-config.resultLimit).reverse().map(e => ({
          at: e.scheduledAt, status: e.status,
          ...(e.status === "completed" && typeof e.output === "string" && { text: e.output }),
        })) };
      }
      if (b.op === "save" || b.op === "preview") {
        const { kind, text, key, at, every, timezone, cron } = b;
        if (
          (kind !== "notify" && kind !== "agent") ||
          !policy.kinds[kind] ||
          typeof text !== "string" ||
          !text.trim() ||
          typeof key !== "string" ||
          !key ||
          (b.id !== undefined && !job)
        )
          throw Error();
        const data = { ...(userId !== undefined && { userId }), kind, text, key };
        const spec: Schedule = { type: "web", data };
        if (
          typeof cron === "string" &&
          typeof timezone === "string" &&
          cron.trim()
        ) {
          spec.cron = cron;
          spec.timezone = timezone;
        } else if (typeof at === "number" && at > Date.now()) {
          if (every !== undefined) {
            if (
              typeof every !== "number" ||
              !Number.isSafeInteger(every) ||
              every <= 0
            )
              throw Error();
            spec.every = every;
            spec.startAt = at;
          } else spec.at = at;
        } else throw Error();
        if (config.validate && !config.validate(userId, structuredClone(spec)))
          throw Error();
        if (b.op === "preview") {
          const preview = scheduler();
          return { next: preview.get(preview.schedule(spec)).next };
        }
        if (job) {
          if (config.resultLimit && (job.spec.data as Reservation).kind !== kind) throw Error();
          clock.update(job.id, spec);
        }
        else if (!jobs.some((j) => (j.spec.data as Reservation).key === key))
          clock.schedule(spec);
      } else if (b.op !== "list") {
        if (!job) throw Error();
        if (b.op === "pause") clock.pause(job.id);
        else if (
          b.op === "resume" &&
          policy.kinds[(job.spec.data as Reservation).kind]
        )
          clock.resume(job.id);
        else if (b.op === "delete") remove(job);
        else throw Error();
      }
      return {
        jobs: owned(userId).map(({ spec, id, state, next, history }) => ({
          id,
          state,
          next,
          last: history.at(-1)?.status,
          ...(config.resultLimit && policy.kinds[(spec.data as Reservation).kind] &&
            { results: true, latest: history.at(-1)?.scheduledAt }),
          at: spec.at ?? spec.startAt,
          every: spec.every,
          cron: spec.cron,
          timezone: spec.timezone,
          kind: (spec.data as Reservation).kind,
          text: (spec.data as Reservation).text,
        })),
      };
    },
  };
}
