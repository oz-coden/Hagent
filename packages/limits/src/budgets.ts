import type {
  Block,
  Counter,
  Job,
  Outcome,
  Rate,
  Rule,
  Rules,
  State,
  Ticket,
} from "./types.js";

export function integer(value: number, min = 0) {
  if (!Number.isSafeInteger(value) || value < min)
    throw RangeError("Invalid limit");
  return value;
}
export function validate(rule: Rule) {
  const reserved = Object.values(rule.reserved ?? {}).reduce(
    (n, x) => n + integer(x),
    0,
  );
  if (rule.concurrent !== undefined) integer(rule.concurrent);
  if (reserved && (rule.concurrent === undefined || reserved > rule.concurrent))
    throw RangeError("Invalid reserved capacity");
  const r = rule.rate;
  if (!r) return;
  integer(r.limit, 1);
  integer(r.periodMs, 1);
  if (r.refill !== undefined) integer(r.refill, 1);
  if (r.offsetMs !== undefined) integer(r.offsetMs);
  if (
    !["fixed", "sliding", "bucket", "custom"].includes(r.kind) ||
    (r.kind === "custom" && !r.check)
  )
    throw TypeError("Invalid rate");
}
export function getRule(rules: Rules, key: string) {
  if (!key || typeof key !== "string") throw Error("Invalid limit key");
  if (typeof rules === "function") {
    const rule = rules(key);
    if (!rule) throw Error("Unknown limit key");
    validate(rule);
    return rule;
  }
  if (!Object.hasOwn(rules, key)) throw Error("Unknown limit key");
  return rules[key]!;
}
export function counter(s: State, key: string, now: number) {
  let c = s.counters.find((x) => x.key === key);
  if (!c) {
    c = { key, history: [], debt: 0, stamp: now, generation: 0 };
    s.counters.push(c);
  }
  return c;
}
function boundary(r: Rate, now: number) {
  const offset = r.offsetMs ?? 0;
  return Math.floor((now - offset) / r.periodMs) * r.periodMs + offset;
}
function refresh(r: Rate, c: Counter, now: number) {
  if (r.kind === "bucket") {
    c.debt = Math.max(
      0,
      c.debt -
        (Math.max(0, now - c.stamp) * (r.refill ?? r.limit)) / r.periodMs,
    );
    c.stamp = Math.max(c.stamp, now);
  } else if (r.kind === "fixed")
    c.history = c.history.filter((h) => h.at >= boundary(r, now));
  else c.history = c.history.filter((h) => h.at > now - r.periodMs);
}
function amount(j: Job, key: string) {
  return j.keys.find((k) => k.key === key)?.cost ?? 0;
}
function charged(t: Ticket, c: Counter) {
  return t.charges.find(
    (x) => x.key === c.key && x.generation === c.generation,
  );
}
export function usage(s: State, key: string, rule: Rule, now: number) {
  const c = counter(s, key, now),
    r = rule.rate;
  if (r) refresh(r, c, now);
  const running = s.running.filter((j) => amount(j, key) > 0);
  const held = running.reduce(
    (n, j) => n + (charged(j, c)?.timing === "completed" ? amount(j, key) : 0),
    0,
  );
  const used =
    held +
    (r?.kind === "bucket" ? c.debt : c.history.reduce((n, h) => n + h.cost, 0));
  const limit = c.limit ?? r?.limit,
    concurrent = c.concurrent ?? rule.concurrent;
  return {
    key,
    used,
    held,
    limit,
    remaining: limit === undefined ? undefined : Math.max(0, limit - used),
    concurrent,
    active: running.length,
    available:
      concurrent === undefined
        ? undefined
        : Math.max(0, concurrent - running.length),
  };
}
function retry(
  r: Rate,
  c: Counter,
  now: number,
  excess: number,
  held: number,
  cost: number,
  limit: number,
) {
  if (cost + held > limit) return;
  if (r.kind === "fixed") return boundary(r, now) + r.periodMs;
  if (r.kind === "bucket")
    return c.stamp + Math.ceil((excess * r.periodMs) / (r.refill ?? r.limit));
  for (const h of c.history) {
    excess -= h.cost;
    if (excess <= 0) return h.at + r.periodMs;
  }
}
export function blocks(s: State, j: Ticket, rules: Rules, now: number) {
  const reasons: Block[] = [];
  for (const { key, cost } of j.keys) {
    const rule = getRule(rules, key),
      r = rule.rate,
      c = counter(s, key, now);
    const { used, held, limit, concurrent, active } = usage(s, key, rule, now);
    if (concurrent !== undefined) {
      let reserved = 0;
      for (const [lane, count] of Object.entries(rule.reserved ?? {})) {
        if (lane === j.lane) continue;
        const inLane = (t: Ticket) => t.lane === lane && amount(t, key) > 0;
        const shortage = Math.max(0, count - s.running.filter(inLane).length);
        reserved += rule.lend
          ? Math.min(shortage, s.waiting.filter(inLane).length)
          : shortage;
      }
      if (active + reserved >= concurrent)
        reasons.push({
          key,
          reason: active >= concurrent ? "concurrency" : "reserved",
          used: active,
          limit: concurrent,
          remaining: 0,
        });
    }
    if (!r || limit === undefined || charged(j, c)) continue;
    const decision =
      r.kind === "custom"
        ? r.check!({
            job: structuredClone(j),
            now,
            used,
            limit,
            cost,
            history: structuredClone(c.history),
          })
        : undefined;
    if (decision ? decision.allowed !== true : used + cost > limit) {
      const at = decision
        ? decision.retryAt
        : retry(r, c, now, used + cost - limit, held, cost, limit);
      reasons.push({
        key,
        reason: "rate",
        used,
        limit,
        remaining: Math.max(0, limit - used),
        ...(at !== undefined && {
          retryAt: at,
          retryAfterMs: Math.max(0, at - now),
        }),
      });
    }
  }
  return reasons;
}
function add(c: Counter, r: Rate, t: Ticket, now: number) {
  refresh(r, c, now);
  const cost = amount(t, c.key);
  if (r.kind === "bucket") c.debt += cost;
  else c.history.push({ id: t.id, cost, at: now });
}
export function charge(
  s: State,
  t: Ticket,
  rules: Rules,
  now: number,
  acceptOnly: boolean,
) {
  for (const { key } of t.keys) {
    const r = getRule(rules, key).rate,
      c = counter(s, key, now);
    if (!r || charged(t, c)) continue;
    const timing =
      typeof r.charge === "function"
        ? r.charge(structuredClone(t))
        : (r.charge ?? "started");
    if (!["started", "completed", "accepted"].includes(timing))
      throw TypeError("Invalid charge timing");
    if (acceptOnly && timing !== "accepted") continue;
    t.charges.push({ key, timing, generation: c.generation });
    if (timing !== "completed") add(c, r, t, now);
  }
}
export function settle(
  s: State,
  t: Ticket,
  rules: Rules,
  now: number,
  outcome: Outcome,
) {
  for (const { key } of t.keys) {
    const r = getRule(rules, key).rate,
      c = counter(s, key, now),
      entry = charged(t, c);
    if (!r || !entry) continue;
    const refund =
      outcome !== "success" &&
      (r.refund?.[outcome] ??
        (entry.timing === "completed" && outcome !== "unknown"));
    if (entry.timing === "completed") {
      if (!refund) add(c, r, t, now);
    } else if (refund) {
      refresh(r, c, now);
      if (r.kind === "bucket") c.debt = Math.max(0, c.debt - amount(t, key));
      else c.history = c.history.filter((h) => h.id !== t.id);
    }
  }
}
