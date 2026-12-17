import { setTimeout as sleep } from "node:timers/promises";
import { ToolError, isToolError, type ToolControl } from "@hagent/core";
import { memoryStore, type Operation } from "./store.js";
import { integer, json, policy, type Settings } from "./policy.js";
export * from "./store.js";
export type { Settings, Policy, Request } from "./policy.js";

function refused(code: string): never {
  throw new ToolError({
    code,
    message: "Tool execution blocked",
    retryable: false,
    outcome: code === "OUTCOME_UNKNOWN" ? "unknown" : "not-executed",
  });
}
function active(row: Operation) {
  return row.state !== "succeeded" && row.state !== "not-executed";
}
type Shared = { value: unknown } | undefined;
async function observe(promise: Promise<Shared>, signal: AbortSignal) {
  signal.throwIfAborted();
  let stop = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export function toolControl(settings: Settings) {
  const store = settings.store ?? memoryStore();
  const poll = integer(settings.pollMs ?? 20);
  if (poll > 2147483647) throw RangeError("Invalid poll interval");
  const max =
    settings.maxRecords === undefined ? Infinity : integer(settings.maxRecords);
  const local = new Map<string, Promise<Shared>>();
  function prune(rows: Map<string, Operation>) {
    const completed = [...rows.values()].filter((r) => !active(r));
    for (const row of completed)
      if (row.expires !== undefined && row.expires <= Date.now())
        rows.delete(row.id);
    const kept = completed
      .filter((r) => rows.has(r.id))
      .sort((a, b) => a.updated - b.updated);
    for (const row of kept.slice(0, Math.max(0, kept.length - max)))
      rows.delete(row.id);
  }
  const control: ToolControl = async (invocation) => {
    const { execute, authorize, ...req } = invocation;
    const { signal } = req;
    const p = policy(settings, req);
    if (!p.key && !p.resource) return execute();
    const id = crypto.randomUUID();
    const start = performance.now();
    let publish!: (value: Shared) => void;
    const sharedResult = new Promise<Shared>((resolve) => {
      publish = resolve;
    });
    local.set(id, sharedResult);
    let waited = false;
    let owned = false;
    let started = false;
    let delivered: Shared;
    const finish = async (state: Operation["state"], result?: string) => {
      await store.transaction((rows) => {
        const row = rows.get(id);
        if (!row || !active(row) || row.state === "unknown")
          refused("OUTCOME_UNKNOWN");
        row.state = state;
        row.updated = Date.now();
        if (result !== undefined) row.result = result;
        if (!active(row)) {
          if (!row.key) rows.delete(id);
          if (p.retainMs !== undefined) row.expires = row.updated + p.retainMs;
          prune(rows);
        }
      });
      owned = false;
    };
    try {
      for (;;) {
        signal.throwIfAborted();
        const decision = await store.transaction((rows) => {
          signal.throwIfAborted();
          if (
            waited &&
            typeof p.wait === "number" &&
            performance.now() - start >= p.wait
          )
            refused("WAIT_TIMEOUT");
          prune(rows);
          const all = [...rows.values()];
          const prior =
            p.key &&
            all.find((r) => r.key === p.key && r.state !== "not-executed");
          if (prior) {
            if (prior.fingerprint !== p.fingerprint)
              refused("OPERATION_CONFLICT");
            if (prior.state === "unknown") refused("OUTCOME_UNKNOWN");
            if (
              p.duplicate === "reuse" &&
              p.saveResult &&
              prior.state === "succeeded" &&
              prior.result !== undefined
            )
              return { type: "reuse", text: prior.result } as const;
            const pending = local.get(prior.id);
            if (p.duplicate === "join" && pending && active(prior))
              return { type: "join", pending } as const;
            refused("DUPLICATE");
          }
          if (p.resource) {
            const owners = all.filter(
              (r) => r.resource === p.resource && active(r),
            );
            if (owners.some((r) => r.state === "unknown"))
              refused("OUTCOME_UNKNOWN");
            if (
              owners.length >= p.limit ||
              owners.some((r) => owners.length >= r.limit)
            )
              return { type: "busy" } as const;
          }
          rows.set(id, {
            id,
            key: p.key,
            fingerprint: p.fingerprint,
            resource: p.resource,
            limit: p.limit,
            state: "pending",
            ...(p.retainMs !== undefined && { retainMs: p.retainMs }),
            updated: Date.now(),
          });
          return { type: "reserved" } as const;
        });
        if (decision.type === "reserved") {
          owned = true;
          break;
        }
        if (decision.type === "busy") {
          waited = true;
          if (p.wait === "reject") refused("BUSY");
          const remaining =
            typeof p.wait === "number"
              ? p.wait - (performance.now() - start)
              : Infinity;
          if (remaining <= 0) refused("WAIT_TIMEOUT");
          await sleep(Math.min(remaining, poll), undefined, { signal }).catch(
            (e) => {
              signal.throwIfAborted();
              throw e;
            },
          );
          continue;
        }
        const shared =
          decision.type === "join"
            ? await observe(decision.pending, signal)
            : { value: JSON.parse(decision.text) };
        await authorize();
        if (!shared) refused("OUTCOME_UNKNOWN");
        return structuredClone(shared.value);
      }
      signal.throwIfAborted();
      await settings.onReserved?.(id, req);
      signal.throwIfAborted();
      await store.transaction((rows) => {
        const row = rows.get(id);
        if (row?.state !== "pending") refused("OUTCOME_UNKNOWN");
        row.state = "running";
        row.updated = Date.now();
      });
      signal.throwIfAborted();
      started = true;
      const value = await execute();
      const result = p.saveResult && p.key ? json(value) : undefined;
      await finish("succeeded", result);
      if (p.duplicate === "join") delivered = { value: structuredClone(value) };
      return value;
    } catch (error) {
      if (owned)
        await finish(
          !started ||
            (isToolError(error) && error.failure.outcome === "not-executed")
            ? "not-executed"
            : "unknown",
        );
      throw error;
    } finally {
      local.delete(id);
      publish(delivered);
    }
  };
  return {
    control,
    async inspect() {
      return store.transaction((rows) => {
        prune(rows);
        return [...rows.values()].map(({ result, ...row }) => row);
      });
    },
    /** Only after the previous worker is stopped and the external outcome verified. */
    async resolve(
      id: string,
      outcome: "succeeded" | "not-executed" | "unknown",
    ) {
      if (!["succeeded", "not-executed", "unknown"].includes(outcome))
        throw Error("Invalid outcome");
      await store.transaction((rows) => {
        const row = rows.get(id);
        if (!row || !active(row) || local.has(id))
          throw Error("Operation unavailable");
        row.state = outcome;
        row.updated = Date.now();
        if (!active(row)) {
          if (!row.key) rows.delete(id);
          if (row.retainMs !== undefined)
            row.expires = row.updated + row.retainMs;
        }
        prune(rows);
      });
    },
  };
}
export * from "./session.js";
