export type Period =
  | "day"
  | "week"
  | "month"
  | "never"
  | { start: number; end: number }
  | ((now: number) => string);
export interface BudgetRule {
  key: string;
  unit: string;
  limit: number;
  mode: "current" | "reserve";
  period?: Period;
  thresholds?: readonly number[];
}
export interface BudgetEvent {
  type: "threshold" | "exhausted" | "rejected" | "reset";
  key: string;
  unit: string;
  period: string;
  used: number;
  held: number;
  limit: number;
  threshold?: number;
}
interface Bucket {
  key: string;
  unit: string;
  period: string;
  used: number;
  sent: number[];
}
interface Hold {
  id: string;
  items: { key: string; amount: number; period: string }[];
}
export interface BudgetState {
  format: 1;
  buckets: Bucket[];
  pending: Hold[];
}
export interface BudgetOptions {
  store?: {
    get(key: string): BudgetState | undefined;
    set(key: string, value: BudgetState): unknown;
  };
  now?: () => number;
  onEvent?: (event: BudgetEvent) => unknown;
}
function amount(n: number) {
  if (!Number.isSafeInteger(n) || n < 0)
    throw RangeError("Expected nonnegative integer units");
  return n;
}
function periodId(p: Period = "never", now: number) {
  if (typeof p === "function") {
    const id = p(now);
    if (typeof id !== "string" || !id.trim()) throw Error("Invalid period ID");
    return id;
  }
  if (typeof p === "object") {
    if (!(now >= p.start && now < p.end))
      throw RangeError("Outside budget period");
    return JSON.stringify([p.start, p.end]);
  }
  if (p === "never") return p;
  const d = new Date(now);
  if (p === "week") d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return p + ":" + d.toISOString().slice(0, p === "month" ? 7 : 10);
}
/** One single-writer snapshot per dedicated store. Hosts supply integer units. */
export function createBudget(
  rules: readonly BudgetRule[],
  options: BudgetOptions = {},
) {
  const store = options.store ?? new Map<string, BudgetState>();
  const byKey = new Map<string, BudgetRule>();
  for (const r of rules) {
    if (
      !r.key.trim() ||
      !r.unit.trim() ||
      byKey.has(r.key) ||
      !["current", "reserve"].includes(r.mode) ||
      r.thresholds?.some((n) => !(n > 0 && n <= 1))
    )
      throw Error("Invalid budget rule");
    amount(r.limit);
    byKey.set(r.key, {
      ...r,
      thresholds: [...new Set([...(r.thresholds ?? []), 1])].sort(
        (a, b) => a - b,
      ),
    });
  }
  function rule(key: string) {
    const r = byKey.get(key);
    if (!r) throw Error("Unknown budget: " + key);
    return r;
  }
  function load(): BudgetState {
    const saved = store.get("budget");
    if (!saved) return { format: 1, buckets: [], pending: [] };
    if (
      saved.format !== 1 ||
      !Array.isArray(saved.buckets) ||
      !Array.isArray(saved.pending)
    )
      throw Error("Unsupported budget state");
    for (const b of saved.buckets)
      if (rule(b.key).unit !== b.unit) throw Error("Budget unit changed");
    return structuredClone(saved);
  }
  function dispatch(events: BudgetEvent[]) {
    for (const event of events) {
      try {
        void Promise.resolve(options.onEvent?.(event)).catch(() => {});
      } catch {
        /* Observers cannot change a committed decision. */
      }
    }
  }
  function view(s: BudgetState, b: Bucket) {
    const held = s.pending.reduce(
      (total, h) =>
        amount(total + (h.items.find((i) => i.key === b.key)?.amount ?? 0)),
      0,
    );
    return {
      key: b.key,
      period: b.period,
      unit: b.unit,
      used: b.used,
      held,
      limit: rule(b.key).limit,
    };
  }
  function reserve(estimates: Readonly<Record<string, number>>) {
    const entries = Object.entries(estimates);
    if (!entries.length) throw Error("Empty reservation");
    const s = load(),
      now = options.now?.() ?? Date.now(),
      events: BudgetEvent[] = [];
    const hold: Hold = { id: crypto.randomUUID(), items: [] };
    for (const [key, n] of entries) {
      const r = rule(key),
        period = periodId(r.period, now);
      amount(n);
      let b = s.buckets.find((row) => row.key === key && row.period === period);
      if (!b || b.period !== period) {
        const reset = s.buckets.some((row) => row.key === key);
        b = { key, unit: r.unit, period, used: 0, sent: [] };
        s.buckets.push(b);
        if (reset) events.push({ type: "reset", ...view(s, b) });
      }
      const v = view(s, b);
      const remaining = r.limit - v.used - v.held;
      if (remaining <= 0 || (r.mode === "reserve" && n > remaining)) {
        dispatch([{ type: "rejected", ...v }]);
        return { ok: false, key } as const;
      }
      hold.items.push({ key, amount: r.mode === "reserve" ? n : 0, period });
    }
    s.pending.push(hold);
    store.set("budget", s);
    dispatch(events);
    return { ok: true, id: hold.id } as const;
  }
  function finish(id: string, actual?: Readonly<Record<string, number>>) {
    const s = load(),
      hold = s.pending.find((h) => h.id === id);
    if (!hold) throw Error("Unknown or finalized reservation");
    s.pending = s.pending.filter((h) => h.id !== id);
    const events: BudgetEvent[] = [];
    if (actual !== undefined) {
      if (Object.keys(actual).length !== hold.items.length)
        throw Error("Incomplete settlement");
      for (const { key, period } of hold.items) {
        if (!Object.hasOwn(actual, key))
          throw Error("Missing settlement: " + key);
        const n = amount(actual[key]!);
        const b = s.buckets.find(
          (row) => row.key === key && row.period === period,
        );
        if (!b) throw Error("Missing bucket");
        // Late settlement releases the carry-over hold. Charge the originating period only.

        b.used = amount(b.used + n);
        for (const threshold of rule(key).thresholds!) {
          if (
            b.used / rule(key).limit < threshold ||
            b.sent.includes(threshold)
          )
            continue;
          b.sent.push(threshold);
          const snapshot = view(s, b);
          events.push({ type: "threshold", threshold, ...snapshot });
          if (threshold === 1) events.push({ type: "exhausted", ...snapshot });
        }
      }
    }
    store.set("budget", s);
    dispatch(events);
  }
  return {
    reserve,
    settle: (id: string, actual: Readonly<Record<string, number>>) => {
      if (!actual) throw Error("Missing settlement");
      finish(id, actual);
    },
    release: (id: string) => finish(id),
    pending: () => load().pending,
    history: () => load().buckets,
    balances: () => {
      const s = load();
      const now = options.now?.() ?? Date.now();
      return [...byKey.values()].map((r) => {
        const period = periodId(r.period, now);
        return view(
          s,
          s.buckets.find((b) => b.key === r.key && b.period === period) ?? {
            key: r.key,
            period,
            unit: r.unit,
            used: 0,
            sent: [],
          },
        );
      });
    },
  };
}
