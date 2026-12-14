import { randomUUID } from "node:crypto";
import type {
  Approval,
  Context,
  EffectTool,
  Identity,
  Obj,
  Outcome,
  Permission,
  Plan,
  Resources,
  Ticket,
  ToolValue,
} from "./types.js";
import type { Config, Entry } from "./registry.js";
import { Clock, settle } from "./clock.js";
import { check, digest, freeze, nat, obj, Stop, valid } from "./guard.js";

export type Op = { id: string; status: Outcome["kind"] };
type Denial = Extract<Outcome, { kind: "unstarted" }>["code"];
export const skip = (code: Denial): Outcome => ({ kind: "unstarted", code });
export function success(x: ToolValue, entry: Entry) {
  obj(x.value);
  check(entry.output(x.value) && (x.units === undefined || nat(x.units)));
  return freeze(structuredClone(x.value));
}
export async function permission(
  d: Config,
  p: Plan,
  c: Context,
  stage: Parameters<NonNullable<Config["authorize"]>>[2],
  clock: Clock,
): Promise<Permission> {
  if (!d.authorize) return p.effect === "pure" ? "allow" : "deny";
  try {
    return await clock.wait(() => d.authorize!(p, c, stage));
  } catch {
    clock.check();
    return "unavailable";
  }
}

// Resource locks also cover aliases. Remove a waiter only after the
// preceding owner releases, including when the waiter is cancelled.
export class Locks {
  private tails = new Map<string, Promise<void>>();
  frozen = new Set<string>();
  broken = false;
  async with<T>(keys: string[], clock: Clock, work: () => Promise<T>) {
    const sorted = [...new Set(keys)].sort();
    const prior = Promise.all(sorted.map((k) => this.tails.get(k)));
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    const tail = prior.then(() => next);
    for (const k of sorted) this.tails.set(k, tail);
    try {
      await clock.wait(() => prior);
      return await work();
    } finally {
      release();
      void tail.then(() => {
        for (const k of sorted)
          if (this.tails.get(k) === tail) this.tails.delete(k);
      });
    }
  }
}
export class Actions {
  private shared = new Map<string, Promise<Outcome>>();
  private closed = new Set<string>();
  attempted = false;
  pending = false;
  constructor(
    private d: Config,
    private r: Resources,
    private locks: Locks,
    private who: Identity,
    private operations: Op[],
  ) {}
  async execute(
    entry: Entry,
    t: EffectTool,
    input: Obj,
    callId: string,
    c: Context,
    timer: Clock,
  ) {
    this.attempted = true;
    const basis = [
      c.scope,
      c.principal,
      c.audience,
      c.intent,
      t.name,
      t.version,
      input,
    ];
    if (t.effect === "external") basis.push(randomUUID());
    else if (t.operationKey === "call") basis.push(callId);
    const key = digest(basis);
    const name = digest([c.scope, c.principal, c.intent, t.name]);
    const old = this.shared.get(key);
    const done =
      old ??
      this.perform(
        entry,
        t,
        input,
        c,
        timer,
        key,
        name,
        digest(["input", basis]),
      );
    this.shared.set(key, done);
    const result = await done;
    if (result.kind === "unstarted" && result.code === "temporary")
      this.shared.delete(key);
    const plan = this.plans.get(key);
    return { result, plan };
  }
  private plans = new Map<string, Plan>();
  private async perform(
    entry: Entry,
    t: EffectTool,
    input: Obj,
    c: Context,
    timer: Clock,
    key: string,
    name: string,
    fingerprint: string,
  ): Promise<Outcome> {
    const journal = this.r.journal!;
    const op: Op = { id: key, status: "unstarted" };
    this.operations.push(op);
    const unknown = (resource?: string): Outcome => {
      this.pending = true;
      op.status = "unknown";
      if (resource) this.locks.frozen.add(resource);
      return { kind: "unknown", operation: key };
    };
    let p: Plan;
    try {
      const { normalized, resource, family, label } = await timer.wait(() =>
        t.plan(input, c),
      );
      obj(normalized);
      check(valid(resource) && valid(family));
      check(
        label === undefined ||
          (valid(label) &&
            label.length <= 512 &&
            !/[\x00-\x1f\x7f]/.test(label)),
      );
      p = freeze({
        ...(label && { label }),
        tool: t.name,
        version: t.version,
        effect: t.effect,
        normalized: structuredClone(normalized),
        resource,
        family,
      });
      this.plans.set(key, p);
    } catch {
      if (timer.signal.aborted) {
        this.closed.add(name);
        try {
          await settle(timer, () =>
            journal.closeFamily(name, c.intent, "timeout"),
          );
        } catch {
          this.locks.broken = true;
          return unknown();
        }
      }
      return skip("temporary");
    }
    const family = digest([c.scope, c.principal, c.intent, p.family]);
    const blocked = () =>
      this.pending ||
      this.locks.broken ||
      this.closed.has(name) ||
      this.closed.has(family) ||
      this.locks.frozen.has(p.resource);
    const close = () => {
      this.closed.add(name);
      this.closed.add(family);
    };
    const recordFailure = () => {
      this.locks.broken = true;
      return unknown(p.resource);
    };
    const closeBeforeClaim = async () => {
      close();
      try {
        await settle(timer, () =>
          journal.closeFamily(family, c.intent, "denied"),
        );
        return skip("denied");
      } catch {
        return recordFailure();
      }
    };
    try {
      return await this.locks.with(
        ["tool:" + name, "family:" + family, "resource:" + p.resource],
        timer,
        async () => {
          if (blocked()) return skip("closed");
          const pre = await permission(this.d, p, c, "prepare", timer);
          if (pre === "deny") return closeBeforeClaim();
          if (pre !== "allow") return skip("temporary");
          const planDigest = digest(p);
          let ticket: Ticket;
          try {
            const claim = await timer.wait(() =>
              journal.claim({
                key,
                family,
                resource: p.resource,
                intent: c.intent,
                fingerprint,
                planDigest,
                ...(p.label && { label: p.label }),
                run: c.run,
              }),
            );
            if (claim.kind === "blocked") {
              close();
              return skip("closed");
            }
            if (claim.kind === "cached") {
              const result = claim.result;
              if (result.kind === "unknown") return unknown(p.resource);
              if (result.kind === "failed" && result.value)
                success({ value: result.value }, entry);
              if (result.kind === "ok") {
                success(result, entry);
                check(valid(result.receipt));
              } else close();
              op.status = result.kind;
              return result;
            }
            check(
              claim.kind === "owner" &&
                claim.ticket.key === key &&
                valid(claim.ticket.fence),
            );
            ticket = freeze({ ...claim.ticket });
          } catch {
            return recordFailure();
          }
          let revision: string | undefined,
            expires = Infinity,
            external: string | undefined,
            units: number | null = null;
          let started = false,
            entered = false,
            denied = false,
            starting = false;
          let result: Outcome = skip("temporary");
          const requireAllow = (x: Permission) => {
            if (x !== "allow") {
              denied = x === "deny";
              throw new Stop("denied");
            }
          };
          const checkStart = () => {
            timer.check();
            if (blocked() || Date.now() >= expires) {
              denied = true;
              throw new Stop("closed");
            }
          };
          const recheck = async () => {
            checkStart();
            requireAllow(await permission(this.d, p, c, "commit", timer));
            if (
              revision !== undefined &&
              (await timer.wait(() => this.d.policyRevision!(c))) !== revision
            ) {
              denied = true;
              throw new Stop("revoked");
            }
            checkStart();
          };
          try {
            if (t.approval === "interactive") {
              revision = await timer.wait(() => this.d.policyRevision!(c));
              check(valid(revision));
              const remaining = timer.left;
              const ms = Math.min(
                this.d.limits.approvalMs,
                Math.max(0, c.deadlineMs - Date.now()),
              );
              expires = Date.now() + ms;
              const approval: Approval = freeze({
                ...this.who,
                run: c.run,
                intent: c.intent,
                operation: key,
                plan: p,
                planDigest,
                revision,
                expiresMs: expires,
              });
              timer.reset(ms);
              requireAllow(
                await timer.wait(() => this.d.approve!(approval, timer.signal)),
              );
              timer.reset(remaining);
            }
            await recheck();
            checkStart();
            if (t.service) {
              const ticketPromise = this.r.external!.take(
                t.service,
                c,
                t.minimumUnits,
              );
              try {
                external = await timer.wait(() => ticketPromise);
                check(valid(external));
              } catch (e) {
                if (timer.signal.aborted) {
                  void ticketPromise
                    .then((id) =>
                      this.r.external!.finish(id, "interrupted", null),
                    )
                    .catch(() => {
                      this.locks.broken = true;
                    });
                }
                throw e;
              }
              await recheck();
              checkStart();
            }
            const ack = await timer.race(() => {
              checkStart();
              starting = true;
              return journal.start(ticket);
            });
            starting = false;
            if (ack === "rejected") {
              denied = true;
              throw new Stop("rejected");
            }
            if (ack !== undefined) {
              starting = true;
              throw new Stop("invalid");
            }
            started = true;
            await recheck();
            checkStart();
            const answer = await timer.wait(() => {
              checkStart();
              entered = true;
              return t.perform(
                p,
                Object.freeze({ ...c, operation: key, recheck }),
              );
            });
            const value = success(answer, entry);
            check(valid(answer.receipt));
            units = answer.units ?? null;
            if (answer.refusal !== undefined) {
              check(valid(answer.refusal));
              result = {
                kind: "failed",
                code: answer.refusal,
                noEffectProof: answer.receipt,
                value,
              };
            } else result = { kind: "ok", value, receipt: answer.receipt };
          } catch {
            if (starting) result = recordFailure();
            else if (entered) result = unknown(p.resource);
            else if (started)
              result = {
                kind: "failed",
                code: "stopped",
                noEffectProof: "no-entry",
              };
            else
              result = skip(
                denied
                  ? "denied"
                  : timer.signal.aborted
                    ? "cancelled"
                    : "temporary",
              );
          }
          const seal =
            denied ||
            timer.signal.aborted ||
            (started && result.kind !== "ok") ||
            starting;
          if (seal) close();
          if (!starting) {
            try {
              await settle(timer, () =>
                journal.finish(ticket, freeze(result), seal),
              );
            } catch {
              result = recordFailure();
            }
          }
          if (external !== undefined) {
            const status =
              result.kind === "ok" ? "ok" : entered ? "interrupted" : "failed";
            try {
              await settle(timer, () =>
                this.r.external!.finish(external!, status, units),
              );
            } catch {
              this.pending = true;
              this.locks.broken = true;
            }
          }
          op.status = result.kind;
          return result;
        },
      );
    } catch {
      if (timer.signal.aborted) return closeBeforeClaim();
      return skip("temporary");
    }
  }
}
