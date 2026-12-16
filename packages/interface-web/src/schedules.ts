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
  ): Promise<void> | void;
}
export function webSchedules(
  config: WebSchedules,
  auth?: WebAuth,
  onError?: (error: unknown) => void,
) {
  const clock = scheduler({
    ...(config.store && { store: config.store }),
    onError: (e) => onError?.(e),
  });
  function available(userId: string | undefined) {
    if (auth ? !userId || !auth.canUse(userId) : userId !== undefined) return;
    const kinds = config.allowed(userId);
    if (kinds.notify || kinds.agent)
      return { kinds, persistent: !!config.store, parse: !!config.parse };
  }
  clock.register("web", ({ data, signal, scheduledAt }) => {
    const item = data as Reservation;
    if (!available(item.userId)?.kinds[item.kind])
      throw Error("Reservation unavailable");
    return config.execute({ ...item, signal, scheduledAt });
  });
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
    start: clock.start,
    stop: clock.stop,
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
        const data: Reservation = { userId, kind, text, key };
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
        if (job) clock.update(job.id, spec);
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
