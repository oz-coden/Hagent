import type { Charge } from "./index.js";

const axes = [
  "interfaceId",
  "model",
  "provider",
  "purpose",
  "trigger",
] as const;
type Axis = (typeof axes)[number];
export type UsageTags = Partial<Record<Exclude<Axis, "model">, string>>;
type Field =
  | "calls"
  | "input"
  | "output"
  | "tokens"
  | "cost"
  | "points"
  | "tools"
  | "limits";
export interface Disclosure {
  fields: readonly Field[];
  axes: readonly Axis[];
}
export interface ReportQuery {
  month?: string;
  by?: string;
  filter?: Record<string, string>;
}
interface ToolEvent {
  at: number;
  event: { kind: string; status: string };
  dimensions: Readonly<Record<string, string>>;
}
interface Reporting {
  timezone: string;
  costUnit?: string;
  pointUnit?: string;
  tools?(): Iterable<ToolEvent>;
  limits?(
    user: string,
  ): readonly {
    metric: Field;
    used: number;
    maximum: number;
    period: string;
  }[];
  now?(): number;
}
interface Summary {
  calls: number;
  knownCost?: number;
  unknownCost?: number;
  knownTokens?: number;
  unknownTokens?: number;
}
interface Ledger {
  records(): Charge[];
  totals(): Summary;
  totalsForUsers?(ids: Iterable<string>): Summary;
  pointTotals?(): { known: number; unknown: number };
  pointTotalsForUsers?(ids: Iterable<string>): {
    known: number;
    unknown: number;
  };
}
function owner(c: Charge) {
  for (const key of c.keys) {
    if (!key.startsWith('["hagent:user",')) continue;
    try {
      const [_, id, period, iface] = JSON.parse(key);
      if (typeof id === "string" && period === null && iface === null)
        return id;
    } catch {}
  }
}
function plus(a: number, b: number) {
  if (!Number.isSafeInteger(b) || b < 0 || !Number.isSafeInteger(a + b))
    throw Error("Invalid usage");
  return a + b;
}
/** Restrict fields and dimensions before returning any data to an Interface. */
export function usageReport(ledger: Ledger, config: Reporting) {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: config.timezone,
    year: "numeric",
    month: "2-digit",
  });
  function month(at: number) {
    const parts = date.formatToParts(at);
    return (
      parts.find((x) => x.type === "year")!.value +
      "-" +
      parts.find((x) => x.type === "month")!.value
    );
  }
  return (
    ids: readonly string[] | undefined,
    policy: Disclosure,
    q: ReportQuery = {},
  ) => {
    const users = ids && new Set(ids),
      current = month(config.now?.() ?? Date.now()),
      period = q.month ?? current;
    const permitted = axes.filter((k) => policy.axes.includes(k));
    const filter = q.filter ?? {};
    if (
      typeof period !== "string" ||
      (period !== "all" && !/^\d{4}-(0[1-9]|1[012])$/.test(period)) ||
      (q.by !== undefined && !permitted.some((k) => k === q.by)) ||
      typeof filter !== "object" ||
      Array.isArray(filter) ||
      Object.entries(filter).some(
        ([k, v]) => !permitted.some((a) => a === k) || typeof v !== "string",
      )
    )
      throw Error("Invalid report filter");
    const has = (field: Field) => policy.fields.includes(field);
    const records = ledger.records();
    const summary = users ? ledger.totalsForUsers?.(users) : ledger.totals();
    const incomplete = summary
      ? summary.calls !==
        (users
          ? records.filter((c) => users.has(owner(c) ?? "")).length
          : records.length)
      : ledger.totals().calls !== records.length;
    type Values = Record<string, number>;
    const groups = new Map<string | null, Values>();
    function empty() {
      const row: Values = {};
      for (const k of [
        "calls",
        "input",
        "output",
        "tokens",
        "cost",
        "points",
      ] as const)
        if (has(k) && !incomplete) {
          row[k] = 0;
          if (k !== "calls") row[k + "Missing"] = 0;
        }
      if (has("tools") && config.tools)
        Object.assign(row, { tools: 0, completed: 0, failed: 0, cancelled: 0 });
      return row;
    }
    const total = empty();
    if (
      incomplete &&
      summary &&
      period === "all" &&
      !q.by &&
      !Object.keys(filter).length
    ) {
      if (has("calls")) total.calls = summary.calls;
      if (has("tokens") && summary.knownTokens !== undefined) {
        total.tokens = summary.knownTokens;
        total.tokensMissing = summary.unknownTokens ?? 0;
      }
      if (has("cost") && summary.knownCost !== undefined) {
        total.cost = summary.knownCost;
        total.costMissing = summary.unknownCost ?? 0;
      }
      const points = users
        ? ledger.pointTotalsForUsers?.(users)
        : ledger.pointTotals?.();
      if (has("points") && points) {
        total.points = points.known;
        total.pointsMissing = points.unknown;
      }
    }
    function rows(
      id: string | undefined,
      at: number,
      tags: UsageTags & { model?: string },
      kind: "tool" | "model",
    ) {
      if (
        (users && (!id || !users.has(id))) ||
        (period !== "all" && month(at) !== period)
      )
        return [];
      if (
        (kind === "tool" && (!has("tools") || !config.tools)) ||
        (kind === "model" &&
          (incomplete ||
            !Object.keys(total).some((k) =>
              ["calls", "input", "output", "tokens", "cost", "points"].includes(
                k,
              ),
            )))
      )
        return [];
      if (Object.entries(filter).some(([k, v]) => tags[k as Axis] !== v))
        return [];
      if (!q.by) return [total];
      const key = tags[q.by as Axis] ?? null;
      if (!groups.has(key)) groups.set(key, empty());
      return [total, groups.get(key)!];
    }
    for (const c of records) {
      for (const row of rows(
        owner(c),
        c.startedAt,
        { ...c.tags, model: c.label },
        "model",
      )) {
        const u = c.usageState === "final" ? c.usage : undefined;
        const values = {
          calls: 1,
          input: u?.inputTokens,
          output: u?.outputTokens,
          tokens:
            u?.totalTokens ??
            (u?.inputTokens !== undefined && u.outputTokens !== undefined
              ? plus(u.inputTokens, u.outputTokens)
              : undefined),
          cost: c.costState === "final" ? c.cost : undefined,
          points: c.points,
        };
        for (const [key, value] of Object.entries(values)) {
          if (!Object.hasOwn(row, key)) continue;
          const name = value === undefined ? key + "Missing" : key;
          row[name] = plus(row[name]!, value ?? 1);
        }
      }
    }
    if (has("tools") && config.tools)
      for (const { at, event, dimensions } of config.tools()) {
        if (
          event.kind !== "tool" ||
          !["completed", "failed", "cancelled"].includes(event.status)
        )
          continue;
        for (const row of rows(dimensions.user, at, dimensions, "tool")) {
          row.tools = plus(row.tools!, 1);
          row[event.status] = plus(row[event.status]!, 1);
        }
      }
    const limits =
      has("limits") && users?.size === 1 && config.limits
        ? config
            .limits([...users][0]!)
            .filter((x) => has(x.metric))
            .map(({ metric, used, maximum, period }) => ({
              metric,
              used,
              maximum,
              period,
              remaining: Math.max(0, maximum - used),
            }))
        : undefined;
    return {
      timezone: config.timezone,
      current,
      period,
      axes: permitted,
      total,
      groups: [...groups].map(([key, values]) => ({ key, values })),
      ...(has("cost") && { costUnit: config.costUnit }),
      ...(has("points") && { pointUnit: config.pointUnit }),
      ...(limits && { limits }),
      incomplete,
    };
  };
}
