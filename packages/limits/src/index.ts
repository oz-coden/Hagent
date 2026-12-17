import { setTimeout as sleep } from "node:timers/promises";
import {
  blocks,
  charge,
  counter,
  getRule,
  integer,
  settle,
  usage,
  validate,
} from "./budgets.js";
import { memoryStore } from "./store.js";
import type {
  Block,
  Change,
  Outcome,
  Request,
  Settings,
  State,
  Ticket,
} from "./types.js";
export * from "./types.js";
export * from "./store.js";

export class LimitError extends Error {
  constructor(readonly blocks: Block[]) {
    super("Request blocked: " + blocks.map((b) => b.reason).join(", "));
  }
}

export function limits(options: Settings = {}) {
  const rules = options.rules ?? {};
  if (typeof rules !== "function") Object.values(rules).forEach(validate);
  const clock = options.clock ?? Date.now;
  const store = options.store ?? memoryStore();
  const lease = integer(options.leaseMs ?? 30000, 3);
  const poll = integer(options.pollMs ?? 25, 1);
  if (poll >= lease || lease > 2147483647)
    throw RangeError("Invalid polling or lease duration");
  if (options.maxQueue !== undefined) integer(options.maxQueue);
  if (options.maxPerGroup !== undefined) integer(options.maxPerGroup);
  if (options.agingMs !== undefined) integer(options.agingMs, 1);
  const listeners = new Set<(event: Change) => void>();
  function emit(event: Change) {
    for (const listener of listeners)
      try {
        void Promise.resolve(listener(structuredClone(event))).catch(() => {});
      } catch {
        /* Observers cannot revoke a committed admission. */
      }
  }
  function order(s: State, now: number, entries: Ticket[]) {
    const score = (j: Ticket) =>
      j.priority +
      (options.agingMs ? Math.floor((now - j.created) / options.agingMs) : 0);
    const select = options.order;
    if (typeof select === "function") {
      const result: Ticket[] = [];
      while (entries.length) {
        const id = select(structuredClone(entries), now);
        const i = entries.findIndex((j) => j.id === id);
        if (i < 0) throw Error("Invalid queue selection");
        result.push(entries.splice(i, 1)[0]!);
      }
      return result;
    }
    if (select === "priority") entries.sort((a, b) => score(b) - score(a));
    if (select === "fair")
      entries.sort(
        (a, b) => s.recent.indexOf(a.group) - s.recent.indexOf(b.group),
      );
    return entries;
  }
  function remove(s: State, t: Ticket, now: number, outcome: Outcome) {
    settle(s, t, rules, now, outcome);
    s.waiting = s.waiting.filter((x) => x.id !== t.id);
    s.running = s.running.filter((x) => x.id !== t.id);
  }
  async function edit<T>(fn: (s: State, now: number, events: Change[]) => T) {
    const { result, events } = await store.transaction((s) => {
      const now = integer(clock());
      const events: Change[] = [];
      for (const t of s.waiting) {
        const timeout = t.deadline !== undefined && now >= t.deadline;
        if (!timeout && t.lease > now) continue;
        remove(s, t, now, "cancelled");
        if (timeout) s.stats.timedOut++;
        else s.stats.expired++;
        events.push({ id: t.id, kind: timeout ? "timeout" : "expired" });
      }
      for (const t of s.running) {
        if (t.lease > now || t.held) continue;
        if (options.expired === "release") remove(s, t, now, "unknown");
        else t.held = true;
        s.stats.expired++;
        events.push({ id: t.id, kind: "expired" });
      }
      return { result: fn(s, now, events), events };
    });
    events.forEach(emit);
    return result;
  }
  function cancel(id: string) {
    return edit((s, now, events) => {
      const t = s.waiting.find((t) => t.id === id);
      if (!t) return false;
      remove(s, t, now, "cancelled");
      s.stats.cancelled++;
      events.push({ id, kind: "cancelled" });
      return true;
    });
  }
  function reject(reason: Block["reason"]): Block[] {
    return [{ key: "", reason }];
  }
  function submit<T>(
    request: Request,
    work: (signal: AbortSignal) => Promise<T> | T,
  ) {
    const id = crypto.randomUUID();
    const keys = request.keys.map((k) =>
      typeof k === "string"
        ? { key: k, cost: 1 }
        : { key: k.key, cost: integer(k.cost, 1) },
    );
    const signal = request.signal ?? new AbortController().signal;
    for (const { key } of keys) getRule(rules, key);
    if (new Set(keys.map((k) => k.key)).size !== keys.length)
      throw Error("Duplicate limit key");
    if (
      (request.group !== undefined && typeof request.group !== "string") ||
      (request.lane !== undefined && typeof request.lane !== "string")
    )
      throw TypeError("Expected string group and lane");
    const priority = request.priority ?? 0;
    if (!Number.isFinite(priority)) throw RangeError("Invalid priority");
    const job = {
      id,
      keys,
      priority,
      group: request.group ?? "",
      lane: request.lane ?? "",
      created: integer(clock()),
    };
    let queued = false,
      position = 0,
      deadline: number | undefined;
    async function acquire() {
      for (;;) {
        signal.throwIfAborted();
        const decision = await edit((s, now, events) => {
          signal.throwIfAborted();
          function denied(reasons: Block[]) {
            s.stats.rejected++;
            events.push({ kind: "rejected", id, blocks: reasons });
            return { type: "rejected", reasons } as const;
          }
          if (!queued && s.paused) return denied(reject("paused"));
          const t: Ticket | undefined = queued
            ? s.waiting.find((x) => x.id === id)
            : { ...job, lease: now + lease, charges: [] };
          if (!t)
            return {
              type: "rejected",
              reasons: reject(
                deadline !== undefined && now >= deadline
                  ? "timeout"
                  : "cancelled",
              ),
            } as const;
          t.lease = now + lease;
          const reasons = blocks(s, t, rules, now);
          const candidates = queued ? [...s.waiting] : [...s.waiting, t];
          // Only competing requests can delay admission on these keys.
          const eligible = candidates.filter((x) =>
            x === t
              ? !reasons.length
              : x.keys.some((k) => keys.some((other) => other.key === k.key)) &&
                !blocks(s, x, rules, now).length,
          );
          if (!s.paused && order(s, now, eligible)[0]?.id === id) {
            charge(s, t, rules, now, false);
            s.waiting = s.waiting.filter((x) => x.id !== id);
            t.started = now;
            s.running.push(t);
            s.recent = s.recent.filter(
              (g) => g !== t.group && s.waiting.some((w) => w.group === g),
            );
            s.recent.push(t.group);
            const waitMs = Math.max(0, now - t.created);
            s.stats.starts++;
            s.stats.waitMs += waitMs;
            s.stats.maxWaitMs = Math.max(s.stats.maxWaitMs, waitMs);
            events.push({ kind: "started", id, waitMs });
            return { type: "started" } as const;
          }
          if (!reasons.length)
            reasons.push(...reject(s.paused ? "paused" : "queue"));
          if (!queued) {
            s.stats.blocked++;
            const mode =
              typeof request.wait === "function"
                ? request.wait(structuredClone(reasons))
                : (request.wait ?? "reject");
            if (mode === "reject" || mode === 0) return denied(reasons);
            if (mode !== "queue") t.deadline = now + integer(mode, 1);
            if (
              s.waiting.length >= (options.maxQueue ?? Infinity) ||
              s.waiting.filter((x) => x.group === t.group).length >=
                (options.maxPerGroup ?? Infinity)
            )
              return denied(reject("queue"));
            s.waiting.push(t);
          }
          if (
            !reasons.some(
              (x) =>
                x.reason === "rate" ||
                x.reason === "queue" ||
                x.reason === "paused",
            )
          )
            charge(s, t, rules, now, true);
          const rank =
            order(s, now, [...s.waiting]).findIndex((x) => x.id === id) + 1;
          if (!queued || rank !== position)
            events.push({
              kind: queued ? "position" : "queued",
              id,
              position: rank,
              blocks: reasons,
            });
          return { type: "queued", rank, deadline: t.deadline } as const;
        });
        if (decision.type === "started") return;
        if (decision.type === "rejected")
          throw new LimitError(decision.reasons);
        queued = true;
        position = decision.rank;
        deadline = decision.deadline;
        await sleep(
          Math.max(1, Math.min(poll, (deadline ?? Infinity) - clock())),
          undefined,
          { signal },
        );
      }
    }
    async function execute() {
      try {
        await acquire();
      } catch (e) {
        if (queued) await cancel(id);
        signal.throwIfAborted();
        throw e;
      }
      let outcome: Outcome = "unknown";
      const stop = new AbortController();
      const combined = AbortSignal.any([signal, stop.signal]);
      let checking = false;
      const timer = setInterval(
        async () => {
          if (checking) return;
          checking = true;
          try {
            const alive = await edit((s, now) => {
              const t = s.running.find((t) => t.id === id);
              if (!t || t.held) return false;
              t.lease = now + lease;
              return true;
            });
            if (!alive) stop.abort(new LimitError(reject("expired")));
          } catch (e) {
            stop.abort(e);
          } finally {
            checking = false;
          }
        },
        Math.floor(lease / 3),
      );
      timer.unref();
      try {
        if (combined.aborted) {
          outcome = "cancelled";
          combined.throwIfAborted();
        }
        const value = await work(combined);
        outcome = "success";
        return value;
      } catch (error) {
        if (outcome !== "cancelled")
          outcome =
            options.classify?.(error, structuredClone(job)) ??
            (stop.signal.aborted
              ? "unknown"
              : signal.aborted
                ? "cancelled"
                : "failure");
        throw error;
      } finally {
        clearInterval(timer);
        await edit((s, now, events) => {
          const t = s.running.find((t) => t.id === id);
          if (t) {
            remove(s, t, now, outcome);
            events.push({ kind: "finished", id, outcome });
          }
        });
      }
    }
    return { id, result: execute(), cancel: () => cancel(id) };
  }
  return {
    submit,
    cancel,
    async run<T>(
      request: Request,
      work: (signal: AbortSignal) => T | Promise<T>,
    ) {
      return submit(request, work).result;
    },
    subscribe(fn: (event: Change) => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    pause(paused = true) {
      return edit((s) => {
        s.paused = paused;
      });
    },
    resume() {
      return edit((s) => {
        s.paused = false;
      });
    },
    update(key: string, limits: { limit?: number; concurrent?: number }) {
      return edit((s, now) => {
        const rule = getRule(rules, key),
          c = counter(s, key, now);
        usage(s, key, rule, now);
        if (limits.limit !== undefined) {
          if (!rule.rate) throw Error("No rate configured");
          c.limit = integer(limits.limit, 1);
        }
        if (limits.concurrent !== undefined) {
          validate({ ...rule, concurrent: limits.concurrent });
          c.concurrent = limits.concurrent;
        }
      });
    },
    reset(key: string) {
      return edit((s, now) => {
        getRule(rules, key);
        const c = counter(s, key, now);
        c.history = [];
        c.debt = 0;
        c.stamp = now;
        c.generation++;
        for (const t of s.running) {
          const entry = t.charges.find(
            (x) => x.key === key && x.timing === "completed",
          );
          if (entry) entry.generation = c.generation;
        }
      });
    },
    resolve(id: string, outcome: Outcome) {
      if (!["success", "failure", "cancelled", "unknown"].includes(outcome))
        throw TypeError("Invalid outcome");
      return edit((s, now, events) => {
        const t = s.running.find((t) => t.id === id && t.held);
        if (!t) throw Error("No held lease");
        remove(s, t, now, outcome);
        events.push({ kind: "finished", id, outcome });
      });
    },
    inspect() {
      return edit((s, now) =>
        structuredClone({
          paused: s.paused,
          stats: s.stats,
          running: s.running,
          waiting: order(s, now, [...s.waiting]).map((t, i) => ({
            ...t,
            position: i + 1,
            waitMs: now - t.created,
            blocks: blocks(s, t, rules, now),
          })),
          limits: (typeof rules === "function"
            ? s.counters.map((c) => c.key)
            : Object.keys(rules)
          ).map((key) => usage(s, key, getRule(rules, key), now)),
        }),
      );
    },
  };
}
export * from "./sessions.js";
