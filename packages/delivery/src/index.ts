import { isDeepStrictEqual } from "node:util";
import {
  number,
  text,
  adapter,
  validate,
  context,
  schedule,
  success,
} from "./policy.js";
import type {
  Options,
  Operator,
  Recipient,
  Item,
  State,
  Status,
  Envelope,
  Event,
  Result,
} from "./types.js";
import { memoryStore } from "./store.js";
export * from "./types.js";
export * from "./store.js";

function find(s: State, id: string, target: string) {
  const item = s.items.find((x) => x.envelope.id === id);
  const r = item?.recipients.find((x) => x.target === target);
  if (!item || !r) throw Error("Unknown destination");
  return { item, r };
}
function due(r: Recipient, now: number) {
  return r.next !== undefined && r.next <= now;
}
export function delivery(options: Options) {
  const store = options.store ?? memoryStore();
  const now = () => number((options.clock ?? Date.now)());
  const listeners = new Set<(event: Event) => unknown>();
  function publish(e: Event) {
    for (const fn of [options.audit, ...listeners])
      if (fn) {
        try {
          Promise.resolve(fn(structuredClone(e))).catch(() => {});
        } catch {
          /* durable history is authoritative */
        }
      }
  }
  function transition(
    item: Item,
    r: Recipient,
    action: Event["action"],
    status: Status,
    at: number,
    op?: Operator,
  ) {
    const event: Event = {
      id: item.envelope.id,
      target: r.target,
      at,
      action,
      before: r.status,
      after: status,
      attempt: r.attempts,
      automatic: !op,
      actor: op?.actor ?? "system",
      reason: op?.reason ?? action,
      changeId: op?.changeId ?? crypto.randomUUID(),
    };
    r.revision++;
    r.updated = at;
    r.status = status;
    delete r.next;
    r.quarantined = false;
    item.history.push(event);
    return structuredClone(event);
  }
  function enqueue(input: Envelope) {
    const envelope = JSON.parse(JSON.stringify(input)) as Envelope;
    if (!isDeepStrictEqual(input, envelope))
      throw Error("Expected lossless JSON");
    validate(envelope, options);
    return store.transaction((s) => {
      const old = s.items.find((i) => i.envelope.id === envelope.id);
      if (old) {
        if (!isDeepStrictEqual(old.envelope, envelope))
          throw Error("Delivery ID conflict");
        return false;
      }
      const at = now();
      s.items.push({
        envelope,
        history: [],
        changes: [],
        recipients: envelope.destinations.map((d) => ({
          ...d,
          key: crypto.randomUUID(),
          attempts: 0,
          revision: 0,
          status: "pending",
          updated: at,
          next: envelope.at,
          quarantined: false,
        })),
      });
      return true;
    });
  }
  function manage(
    id: string,
    target: string,
    operator: Operator,
    action: "retry" | "cancel" | "resolve" | "interrupt",
    revision: number,
    status: Status,
    allowDuplicate = false,
  ) {
    const op = {
      actor: text(operator.actor),
      changeId: text(operator.changeId),
      reason: text(operator.reason),
    };
    if (
      !options.manage ||
      options.manage(structuredClone(op), action, id, target) !== true
    )
      throw Error("Management denied");
    const event = store.transaction((s) => {
      const { item, r } = find(s, id, target);
      if (item.changes.includes(op.changeId)) throw Error("Duplicate change");
      if (r.revision !== revision) throw Error("Stale revision");
      const at = now();
      if (action === "retry") {
        if (
          !["unknown", "failed", "blocked"].includes(r.status) ||
          (r.status === "unknown" &&
            allowDuplicate !== true &&
            r.policy?.mode !== "idempotent")
        )
          throw Error("Unsafe retry");
        if (
          item.envelope.expiresAt !== undefined &&
          at >= item.envelope.expiresAt
        )
          throw Error("Expired");
      } else if (action === "interrupt") {
        if (r.status !== "sending") throw Error("Not sending");
      } else if (action === "resolve") {
        if (
          !["accepted", "delivered", "failed"].includes(status) ||
          !(
            r.status === "unknown" ||
            (r.status === "accepted" &&
              (status === "delivered" || status === "failed"))
          )
        )
          throw Error("Invalid reconciliation");
      } else if (!["pending", "failed", "blocked"].includes(r.status))
        throw Error("Cannot cancel");
      const event = transition(item, r, action, status, at, op);
      item.changes.push(op.changeId);
      if (action === "retry") r.next = at;
      if (action === "interrupt" || status === "failed")
        schedule(
          options,
          item,
          r,
          { status: status === "failed" ? "failed" : "unknown" },
          at,
        );
      return event;
    });
    publish(event);
    return event;
  }
  async function attempt(item: Item, r: Recipient, signal: AbortSignal) {
    const ctx = context(item, r, r.attempts + 1);
    async function start(inner: AbortSignal) {
      const active = AbortSignal.any([signal, inner]);
      active.throwIfAborted();
      const a = adapter(options, r);
      const expired =
        item.envelope.expiresAt !== undefined &&
        now() >= item.envelope.expiresAt;
      const allowed =
        !expired &&
        (await options.authorize(structuredClone(ctx), active)) === true;
      active.throwIfAborted();
      const claim = store.transaction((s) => {
        const current = find(s, ctx.id, ctx.target);
        const row = current.r,
          at = now();
        if (s.paused || row.revision !== r.revision || !due(row, at)) return;
        if (
          expired ||
          (item.envelope.expiresAt !== undefined &&
            at >= item.envelope.expiresAt)
        )
          return transition(current.item, row, "expire", "expired", at);
        if (!allowed) {
          const denied = row.policy?.denied;
          const event = transition(
            current.item,
            row,
            "deny",
            denied === "cancel" ? "cancelled" : "blocked",
            at,
          );
          if (denied === "defer")
            row.next = number(at + (row.policy?.delayMs ?? 0));
          return event;
        }
        delete row.receipt;
        row.attempts++;
        return transition(current.item, row, "claim", "sending", at);
      });
      if (!claim) return;
      if (claim.after !== "sending") {
        publish(claim);
        return;
      }
      let result: Result;
      try {
        let pending: Result | Promise<Result>;
        try {
          pending = a.send(structuredClone(ctx), active);
        } finally {
          publish(claim);
        }
        result = await pending;
        if (
          !result ||
          !["accepted", "delivered", "unknown", "failed"].includes(
            result.status,
          )
        )
          result = { status: "unknown" };
      } catch {
        result = { status: "unknown" };
      }
      const event = store.transaction((s) => {
        const current = find(s, ctx.id, ctx.target);
        const row = current.r;
        if (row.revision !== r.revision + 1 || row.status !== "sending") return;
        const at = now();
        const event = transition(
          current.item,
          row,
          "result",
          result.status,
          at,
        );
        if ("receipt" in result && result.receipt !== undefined)
          row.receipt = text(result.receipt);
        schedule(options, current.item, row, result, at);
        return event;
      });
      if (event) publish(event);
    }
    if (options.around)
      await options.around(structuredClone(ctx), signal, start);
    else await start(signal);
  }
  function list() {
    return store.transaction((s) => structuredClone(s.items));
  }
  async function dispatch(signal = new AbortController().signal) {
    const snapshot = store.transaction((s) =>
      s.paused ? [] : structuredClone(s.items),
    );
    const errors: { id: string; target: string }[] = [];
    for (const item of snapshot)
      for (const r of item.recipients) {
        signal.throwIfAborted();
        if (!due(r, now())) continue;
        try {
          await attempt(item, r, signal);
        } catch {
          signal.throwIfAborted();
          errors.push({ id: item.envelope.id, target: r.target });
        }
      }
    return errors;
  }
  return {
    enqueue,
    dispatch,
    list,
    pause() {
      store.transaction((s) => {
        s.paused = true;
      });
    },
    resume() {
      store.transaction((s) => {
        s.paused = false;
      });
    },
    subscribe(fn: (event: Event) => unknown) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    inspect(id: string) {
      const item = list().find((x) => x.envelope.id === id);
      if (!item) throw Error("Unknown delivery");
      return { ...item, success: success(item, options) };
    },
    unresolved(ageMs = 0) {
      const until = now() - number(ageMs);
      return list().flatMap((item) =>
        item.recipients
          .filter(
            (r) =>
              r.updated <= until &&
              (["failed", "unknown", "sending", "blocked"].includes(r.status) ||
                (r.status === "accepted" &&
                  r.policy?.completeOn === "delivered")),
          )
          .map((r) => ({ id: item.envelope.id, ...r })),
      );
    },
    retry(
      id: string,
      target: string,
      revision: number,
      op: Operator,
      allowDuplicate = false,
    ) {
      return manage(
        id,
        target,
        op,
        "retry",
        revision,
        "pending",
        allowDuplicate,
      );
    },
    cancel(id: string, target: string, revision: number, op: Operator) {
      return manage(id, target, op, "cancel", revision, "cancelled");
    },
    interrupt(id: string, target: string, revision: number, op: Operator) {
      return manage(id, target, op, "interrupt", revision, "unknown");
    },
    resolve(
      id: string,
      target: string,
      revision: number,
      status: "delivered" | "accepted" | "failed",
      op: Operator,
    ) {
      return manage(id, target, op, "resolve", revision, status);
    },
    archive(before: number) {
      return store.transaction((s) => {
        let removed = 0;
        for (const i of s.items) {
          const count = i.history.length;
          i.history = i.history.filter((e) => e.at >= number(before));
          removed += count - i.history.length;
        }
        return removed;
      });
    },
  };
}
