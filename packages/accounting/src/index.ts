import type { Provider, Usage } from "@hargeness/core";

export interface Limit {
  /** Identity of a shared budget, e.g. user, user/month or task. */
  key: string;
  calls?: number;
  tokens?: number;
  cost?: number;
}

export interface Charge {
  format: 1;
  id: string;
  label: string;
  keys: string[];
  startedAt: number;
  finishedAt?: number;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  usageState: "missing" | "provisional" | "final";
  usage?: Usage;
  costState: "missing" | "final";
  /** Nonnegative integer in a single host-defined unit. */
  cost?: number;
}
export interface LedgerStore {
  get(id: string): Charge | undefined;
  set(id: string, value: Charge): unknown;
  values(): Iterable<Charge>;
}

export interface Plan {
  limits: readonly Limit[];
  /** Return undefined when the reported fields are insufficient. */
  price?(usage: Usage, model: string): number | undefined;
}

export class BudgetExceeded extends Error {
  constructor(
    readonly key: string,
    readonly metric: "calls" | "tokens" | "cost",
  ) {
    super("Budget unavailable: " + key + " (" + metric + ")");
  }
}

function amount(n: number) {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new RangeError("Expected a nonnegative safe integer");
  return n;
}

function tokens(usage: Usage) {
  const {
    inputTokens: input,
    outputTokens: output,
    totalTokens: total,
  } = usage;
  if (input !== undefined) amount(input);
  if (output !== undefined) amount(output);
  if (total !== undefined) return amount(total);
  if (input !== undefined && output !== undefined)
    return amount(input + output);
}

interface Report {
  usage?: Usage;
  cost?: number;
}
function apply(record: Charge, report: Report, provisional = false) {
  if (report.usage !== undefined) {
    const total = tokens(report.usage);
    record.usage = structuredClone(report.usage);
    record.usageState =
      provisional || total === undefined ? "provisional" : "final";
  }
  if (report.cost !== undefined) {
    record.cost = amount(report.cost);
    record.costState = "final";
  }
}

/** Single owner. Admission and insertion are synchronous, before dispatch. */
export function accounting(store: LedgerStore = new Map<string, Charge>()) {
  const existing = Array.from(store.values());
  if (
    existing.some(
      (e) =>
        e.format !== 1 || typeof e.id !== "string" || !Array.isArray(e.keys),
    )
  )
    throw new Error("Unsupported accounting record");
  for (const entry of existing) {
    if (entry.status === "running")
      store.set(entry.id, { ...entry, status: "interrupted" });
  }
  function records(key?: string) {
    return Array.from(store.values())
      .filter((e) => key === undefined || e.keys.includes(key))
      .map((e) => structuredClone(e));
  }
  function totals(key?: string) {
    let knownTokens = 0,
      knownCost = 0,
      unknownTokens = 0,
      unknownCost = 0;
    const entries = records(key);
    for (const entry of entries) {
      const count =
        entry.usageState === "final" && entry.usage
          ? tokens(entry.usage)
          : undefined;
      if (count === undefined) unknownTokens++;
      else knownTokens = amount(knownTokens + count);
      if (entry.costState === "final" && entry.cost !== undefined)
        knownCost = amount(knownCost + entry.cost);
      else unknownCost++;
    }
    return {
      calls: entries.length,
      tokens: unknownTokens ? undefined : knownTokens,
      cost: unknownCost ? undefined : knownCost,
      knownTokens,
      knownCost,
      unknownTokens,
      unknownCost,
    };
  }
  function begin(label: string, limits: readonly Limit[]) {
    const keys = new Set<string>();
    for (const limit of limits) {
      if (!limit.key.trim() || keys.has(limit.key))
        throw new Error("Invalid or duplicate budget key");
      keys.add(limit.key);
      if (
        limit.calls === undefined &&
        limit.tokens === undefined &&
        limit.cost === undefined
      )
        continue;
      const used = totals(limit.key);
      for (const metric of ["calls", "tokens", "cost"] as const) {
        const cap = limit[metric];
        if (cap === undefined) continue;
        const maximum = amount(cap);
        const value = used[metric];
        if (value === undefined || value >= maximum)
          throw new BudgetExceeded(limit.key, metric);
      }
    }
    const id = crypto.randomUUID();
    store.set(id, {
      format: 1,
      id,
      label,
      keys: [...keys],
      startedAt: Date.now(),
      status: "running",
      usageState: "missing",
      costState: "missing",
    });
    return id;
  }
  function read(id: string) {
    const record = store.get(id);
    if (!record || record.id !== id) throw new Error("Unknown charge");
    return structuredClone(record);
  }
  function finish(
    id: string,
    status: "completed" | "cancelled" | "failed",
    report: Report = {},
  ) {
    const record = read(id);
    if (record.status !== "running") throw new Error("Charge already finished");
    record.status = status;
    record.finishedAt = Date.now();
    apply(record, report, status !== "completed");
    store.set(id, record);
  }
  function settle(id: string, report: Report) {
    const record = read(id);
    if (record.status === "running") throw new Error("Charge still running");
    if (
      (report.usage !== undefined && record.usageState === "final") ||
      (report.cost !== undefined && record.costState === "final")
    )
      throw new Error("Already settled");
    apply(record, report);
    store.set(id, record);
  }
  function wrap(
    provider: Provider,
    plan: Plan | ((model: string) => Plan),
  ): Provider {
    return {
      capabilities: provider.capabilities,
      async generate(request) {
        const { model, signal } = request;
        signal.throwIfAborted();
        const { limits, price } =
          typeof plan === "function" ? plan(model) : plan;
        const id = begin(model, limits);
        let latest: Usage | undefined;
        let reply;
        try {
          reply = await provider.generate({
            ...request,
            onUsage(value) {
              const record = read(id);
              if (record.status !== "running") return;
              apply(record, { usage: value }, true);
              store.set(id, record);
              latest = record.usage;
              request.onUsage(value);
            },
          });
        } catch (error) {
          finish(
            id,
            signal.aborted ? "cancelled" : "failed",
            latest ? { usage: latest } : {},
          );
          throw error;
        }
        // Persist the outcome even if the host's pricing function throws.
        finish(
          id,
          signal.aborted ? "cancelled" : "completed",
          latest ? { usage: latest } : {},
        );
        if (!signal.aborted && latest && price) {
          const cost = price(latest, model);
          if (cost !== undefined) settle(id, { cost });
        }
        return reply;
      },
    };
  }
  return { wrap, begin, finish, settle, records, totals };
}
export * from "./budget.js";
