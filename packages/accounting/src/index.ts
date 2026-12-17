import { isDeepStrictEqual } from "node:util";
import {
  snapshot,
  validateReview,
  difference,
  report,
  observe,
  type RecoveryOptions,
  type Tracking,
  type Submission,
  type Audit,
  type Review,
  type Metric,
  type Unresolved,
} from "./recovery.js";
export * from "./recovery.js";
import type { UsageTags } from "./report.js";
export * from "./report.js";
import { notifyMeasurement, type Observer } from "@hagent/core";
import type { Provider, Usage } from "@hagent/core";

export interface Limit {
  unresolved?: Unresolved;
  /** Identity of a shared budget, e.g. user, user/month or task. */
  key: string;
  calls?: number;
  tokens?: number;
  cost?: number;
  points?: number;
}

export interface Charge {
  tracking?: Tracking;
  submission?: Submission;
  /** Post-finish settlements since revision tracking was introduced. */
  settlements?: number;
  reviews?: Audit[];
  archivedChangeIds?: string[];
  trackPoints?: boolean;
  points?: number;
  tags?: UsageTags;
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
  tracking?: () => Tracking;
  requestId?: (reply: import("@hagent/core").Reply) => string | undefined;
  tags?: UsageTags;
  points?(usage: Usage | undefined, model: string): number | undefined;
  onMeasure?: Observer;
  limits: readonly Limit[];
  /** Return undefined when the reported fields are insufficient. */
  price?(usage: Usage, model: string): number | undefined;
}

export class BudgetExceeded extends Error {
  constructor(
    readonly key: string,
    readonly metric: "calls" | "tokens" | "cost" | "points",
  ) {
    super("Budget unavailable: " + key + " (" + metric + ")");
  }
}

function amount(n: number) {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new RangeError("Expected a nonnegative safe integer");
  return n;
}

/** Read from the same snapshot used to prepare a correction. */
export function chargeRevision(record: Charge) {
  return amount(
    amount(record.settlements ?? 0) +
      (record.reviews?.length ?? 0) +
      (record.archivedChangeIds?.length ?? 0),
  );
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

export interface Report {
  points?: number;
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
  if (report.points !== undefined) record.points = amount(report.points);
  if (report.cost !== undefined) {
    record.cost = amount(report.cost);
    record.costState = "final";
  }
}

interface Sums {
  calls: number;
  knownTokens: number;
  knownCost: number;
  unknownTokens: number;
  unknownCost: number;
}
function empty(): Sums {
  return {
    calls: 0,
    knownTokens: 0,
    knownCost: 0,
    unknownTokens: 0,
    unknownCost: 0,
  };
}
type Counters = Sums & { knownPoints?: number; unknownPoints?: number };
function adjust(s: Counters, entry: Charge, sign: 1 | -1) {
  const count =
    entry.usageState === "final" && entry.usage
      ? tokens(entry.usage)
      : undefined;
  const cost = entry.costState === "final" ? entry.cost : undefined;
  return {
    calls: amount(s.calls + sign),
    knownPoints: amount((s.knownPoints ?? 0) + sign * (entry.points ?? 0)),
    unknownPoints: amount(
      (s.unknownPoints ?? s.calls) + sign * Number(entry.points === undefined),
    ),
    knownTokens: amount(s.knownTokens + sign * (count ?? 0)),
    knownCost: amount(s.knownCost + sign * (cost ?? 0)),
    unknownTokens: amount(s.unknownTokens + sign * Number(count === undefined)),
    unknownCost: amount(s.unknownCost + sign * Number(cost === undefined)),
  };
}
type Summary = { format: "summary-v1"; key: string | null; sums: Counters };
export type CompactRow = Charge | Summary;
export interface CompactStore {
  get(id: string): CompactRow | undefined;
  values(): Iterable<CompactRow>;
  batch(
    changes: readonly { id: string; value: CompactRow | undefined }[],
  ): void;
}
/** Archive resolved charges atomically. Retain unresolved entries for reconciliation. */
export function compactAccounting(
  table: CompactStore,
  config: RecoveryOptions = {},
) {
  const index = new Map<string | null, Counters>();
  const pending: Charge[] = [];
  for (const row of table.values()) {
    if (row.format !== "summary-v1") {
      pending.push(row);
      continue;
    }
    const { calls, knownTokens, knownCost, unknownTokens, unknownCost } =
      row.sums;
    if (
      (row.key !== null && typeof row.key !== "string") ||
      index.has(row.key) ||
      unknownTokens !== 0 ||
      unknownCost !== 0
    )
      throw Error("Invalid accounting summary");
    index.set(row.key, {
      calls: amount(calls),
      knownPoints: amount(row.sums.knownPoints ?? 0),
      unknownPoints: amount(row.sums.unknownPoints ?? calls),
      knownTokens: amount(knownTokens),
      knownCost: amount(knownCost),
      unknownTokens,
      unknownCost,
    });
  }
  return ledger(
    {
      *values() {
        for (const row of table.values())
          if (row.format !== "summary-v1") yield row;
      },
      get(id) {
        const row = table.get(id);
        return row?.format === 1 ? row : undefined;
      },
      set(id, value) {
        if (
          value.tracking ||
          value.reviews ||
          value.status === "running" ||
          (value.trackPoints && value.points === undefined) ||
          value.costState !== "final" ||
          value.usageState !== "final"
        ) {
          table.batch([{ id, value }]);
          return;
        }
        const changes = [null, ...value.keys].map((key) => {
          const id = JSON.stringify(["summary", key]);
          const row = table.get(id);
          if (row && (row.format !== "summary-v1" || row.key !== key))
            throw Error("Invalid accounting summary");
          const sums = adjust(row?.sums ?? empty(), value, 1);
          return { id, value: { format: "summary-v1" as const, key, sums } };
        });
        table.batch([...changes, { id, value: undefined }]);
      },
    },
    index,
    pending,
    config,
  );
}

/** Single owner. Admission and insertion are synchronous, before dispatch. */
export function accounting(
  store: LedgerStore = new Map<string, Charge>(),
  config: RecoveryOptions = {},
) {
  return ledger(store, new Map(), undefined, config);
}
function ledger(
  store: LedgerStore,
  index: Map<string | null, Counters>,
  existing = Array.from(store.values()),
  config: RecoveryOptions = {},
) {
  if (config.maxUnknown !== undefined && amount(config.maxUnknown) === 0)
    throw RangeError("Invalid maxUnknown");
  function update(record: Charge, previous?: Charge, persist = true) {
    const changes = new Map<string | null, Counters>();
    for (const key of [null, ...record.keys]) {
      const current = index.get(key) ?? empty();
      changes.set(
        key,
        adjust(previous ? adjust(current, previous, -1) : current, record, 1),
      );
    }
    if (persist) store.set(record.id, record);
    for (const [key, sums] of changes) index.set(key, sums);
  }

  if (
    existing.some(
      (e) =>
        e.format !== 1 || typeof e.id !== "string" || !Array.isArray(e.keys),
    )
  )
    throw new Error("Unsupported accounting record");
  for (const entry of existing) {
    update(entry, undefined, false);
    if (entry.status === "running")
      store.set(entry.id, {
        ...entry,
        status: "interrupted",
        ...(entry.submission === "sending" && {
          submission: "unknown" as const,
        }),
      });
  }
  function records(key?: string) {
    return Array.from(store.values())
      .filter((e) => key === undefined || e.keys.includes(key))
      .map((e) => structuredClone(e));
  }
  function totals(key?: string) {
    const { knownPoints, unknownPoints, ...sums }: Counters =
      index.get(key ?? null) ?? empty();
    return {
      ...sums,
      tokens: sums.unknownTokens ? undefined : sums.knownTokens,
      cost: sums.unknownCost ? undefined : sums.knownCost,
    };
  }
  function totalsForUsers(ids: Iterable<string>, window: UserWindow = {}) {
    const result = empty();
    for (const id of new Set(ids)) {
      const row = totals(userKey(id, window));
      for (const metric of Object.keys(result) as (keyof Sums)[])
        result[metric] = amount(result[metric] + row[metric]);
    }
    return {
      ...result,
      tokens: result.unknownTokens ? undefined : result.knownTokens,
      cost: result.unknownCost ? undefined : result.knownCost,
    };
  }
  function pointTotals(key?: string) {
    const row = index.get(key ?? null);
    const known = row?.knownPoints ?? 0,
      unknown = row?.unknownPoints ?? 0;
    return { known, unknown, points: unknown ? undefined : known };
  }
  function pointTotalsForUsers(ids: Iterable<string>, window: UserWindow = {}) {
    let known = 0,
      unknown = 0;
    for (const id of new Set(ids)) {
      const p = pointTotals(userKey(id, window));
      known = amount(known + p.known);
      unknown = amount(unknown + p.unknown);
    }
    return { known, unknown, points: unknown ? undefined : known };
  }
  function checkBudget(
    limit: Limit,
    metric: Metric,
    cap: number,
    incoming?: number,
  ) {
    const current: Counters = index.get(limit.key) ?? empty();
    const known =
      metric === "tokens"
        ? current.knownTokens
        : metric === "cost"
          ? current.knownCost
          : (current.knownPoints ?? 0);
    const missing =
      metric === "tokens"
        ? current.unknownTokens
        : metric === "cost"
          ? current.unknownCost
          : (current.unknownPoints ?? current.calls);
    const mode = limit.unresolved ?? "block";
    if (
      known >= cap ||
      (missing > 0 && mode === "block") ||
      (config.maxUnknown !== undefined && missing >= config.maxUnknown)
    )
      throw new BudgetExceeded(limit.key, metric);
    if (mode === "block" || mode === "allow") return;
    const estimates = records(limit.key)
      .filter((row) =>
        metric === "tokens"
          ? row.usageState !== "final"
          : row[metric] === undefined,
      )
      .map((row) => row.tracking?.estimate?.[metric]);
    if (typeof mode === "function") {
      if (
        mode({
          key: limit.key,
          metric,
          known,
          missing,
          estimates,
          limit: cap,
          ...(incoming !== undefined && { incoming }),
        }) === true
      )
        return;
    } else if (
      mode === "reserve" &&
      estimates.length === missing &&
      incoming !== undefined &&
      estimates.every((n) => n !== undefined)
    ) {
      const held = estimates.reduce<number>((sum, n) => amount(sum + n!), 0);
      if (known + held < cap && amount(known + held + incoming) <= cap) return;
    }
    throw new BudgetExceeded(limit.key, metric);
  }
  function mark(id: string, submission: Submission, requestId?: string) {
    const row = read(id);
    if (
      !row.tracking ||
      row.status !== "running" ||
      !["sending", "unknown", "accepted"].includes(submission) ||
      (row.submission === "accepted" && submission !== "accepted") ||
      (row.submission === "unknown" && submission === "sending")
    )
      throw Error("Invalid submission transition");
    if (requestId !== undefined) {
      if (
        !requestId.trim() ||
        (row.tracking.requestId && row.tracking.requestId !== requestId)
      )
        throw Error("Request id conflict");
      row.tracking.requestId = requestId;
    }
    row.submission = submission;
    store.set(id, row);
  }
  let paused = false;
  const subscribers = new Set<(event: Audit) => unknown>();
  function review(input: Review, action: "correct" | "reconcile") {
    const r = validateReview(input);
    if (
      config.authorize &&
      config.authorize(structuredClone(r), action) !== true
    )
      throw Error("Review denied");
    const previous = read(r.id);
    if (previous.archivedChangeIds?.includes(r.changeId))
      throw Error("Archived change");
    const existing = previous.reviews?.find(
      (e) => e.review.changeId === r.changeId,
    );
    if (existing) {
      if (action !== existing.action || !isDeepStrictEqual(existing.review, r))
        throw Error("Conflicting review");
      return structuredClone(existing);
    }
    if (paused || previous.status === "running")
      throw Error("Review unavailable");
    if (
      (action === "correct" || r.revision !== undefined) &&
      r.revision !== chargeRevision(previous)
    )
      throw Error("Stale revision");
    const record = structuredClone(previous);
    const change = report(r.values);
    if (action === "reconcile") {
      if (
        (change.usage && record.usageState === "final") ||
        (change.cost !== undefined && record.costState === "final") ||
        (change.points !== undefined && record.points !== undefined)
      )
        throw Error("Already settled");
    }
    if (r.requestId) {
      if (
        !record.tracking ||
        (record.tracking.requestId && r.requestId !== record.tracking.requestId)
      )
        throw Error("Request id conflict");
      record.tracking.requestId = r.requestId;
    }
    if (r.submission) {
      if (record.submission === "accepted" && r.submission === "unsent")
        throw Error("Submission conflict");
      record.submission = r.submission;
    }
    const before = snapshot(previous);
    apply(record, change);
    if (
      action === "correct" &&
      change.points === undefined &&
      change.cost !== undefined
    ) {
      const points = config.recalculatePoints?.(
        structuredClone(record),
        structuredClone(r),
      );
      if (points !== undefined) record.points = amount(points);
    }
    const after = snapshot(record);
    const event: Audit = {
      action,
      at: Date.now(),
      review: r,
      before,
      after,
      delta: difference(before, after),
      ...(previous.submission && { previousSubmission: previous.submission }),
    };
    (record.reviews ??= []).push(event);
    update(record, previous);
    observe(config.audit, event);
    for (const fn of subscribers) observe(fn, event);
    return structuredClone(event);
  }
  function outstanding(ageMs = 0) {
    const until = Date.now() - amount(ageMs);
    return records().filter(
      (r) =>
        r.status !== "running" &&
        r.startedAt <= until &&
        (r.costState !== "final" ||
          r.usageState !== "final" ||
          (r.trackPoints && r.points === undefined) ||
          r.submission === "unknown" ||
          r.submission === "sending"),
    );
  }
  async function recover(
    lookup: (
      record: Charge,
    ) => Promise<Review | undefined> | Review | undefined,
  ) {
    const results: { id: string; status: "settled" | "pending" | "failed" }[] =
      [];
    if (paused) return results;
    const ids = outstanding(config.overdueMs ?? 0).map((r) => r.id);
    if (ids.length) observe(config.onOverdue, ids);
    for (const row of outstanding()) {
      if (paused) break;
      try {
        const match = await lookup(row);
        if (paused) break;
        if (match) {
          if (match.id !== row.id) throw Error("Wrong charge");
          review({ ...match, source: "provider" }, "reconcile");
        }
        results.push({
          id: row.id,
          status:
            match && !outstanding().some((r) => r.id === row.id)
              ? "settled"
              : "pending",
        });
      } catch {
        results.push({ id: row.id, status: "failed" });
      }
    }
    return results;
  }
  function begin(
    label: string,
    limits: readonly Limit[],
    tags?: UsageTags,
    trackPoints = false,
    tracking?: Tracking,
  ) {
    if (tracking) {
      if (
        !tracking.operationId.trim() ||
        records().some((r) => r.tracking?.operationId === tracking.operationId)
      )
        throw Error("Invalid or duplicate operation");
      for (const n of Object.values(tracking.estimate ?? {})) amount(n);
      if (tracking.estimate?.points !== undefined) trackPoints = true;
    }
    const keys = new Set<string>();
    for (const limit of limits) {
      if (!limit.key.trim() || keys.has(limit.key))
        throw new Error("Invalid or duplicate budget key");
      keys.add(limit.key);
      if (limit.points !== undefined) {
        trackPoints = true;
        checkBudget(
          limit,
          "points",
          amount(limit.points),
          tracking?.estimate?.points,
        );
      }
      if (
        limit.calls !== undefined &&
        totals(limit.key).calls >= amount(limit.calls)
      )
        throw new BudgetExceeded(limit.key, "calls");
      for (const metric of ["tokens", "cost"] as const) {
        const cap = limit[metric];
        if (cap !== undefined)
          checkBudget(limit, metric, amount(cap), tracking?.estimate?.[metric]);
      }
    }
    const id = crypto.randomUUID();
    update({
      format: 1,
      ...(tracking && {
        tracking: structuredClone(tracking),
        submission: "unsent" as const,
      }),
      id,
      label,
      ...(trackPoints && { trackPoints: true }),
      ...(tags && { tags: structuredClone(tags) }),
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
    const previous = read(id);
    const record = { ...previous };
    if (record.status !== "running") throw new Error("Charge already finished");
    record.status = status;
    if (record.submission === "sending") record.submission = "unknown";
    record.finishedAt = Date.now();
    apply(record, report, status !== "completed");
    update(record, previous);
  }
  function settle(id: string, report: Report) {
    const previous = read(id);
    const record = { ...previous };
    if (record.status === "running") throw new Error("Charge still running");
    if (
      (report.usage !== undefined && record.usageState === "final") ||
      (report.points !== undefined && record.points !== undefined) ||
      (report.cost !== undefined && record.costState === "final")
    )
      throw new Error("Already settled");
    apply(record, report);
    if (!isDeepStrictEqual(record, previous)) {
      record.settlements = amount((previous.settlements ?? 0) + 1);
      update(record, previous);
    }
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
        const { limits, price, onMeasure, tags, points, tracking, requestId } =
          typeof plan === "function" ? plan(model) : plan;
        const id = begin(model, limits, tags, !!points, tracking?.());
        let latest: Usage | undefined;
        let reply;
        let completed = false;
        try {
          if (tracking) mark(id, "sending");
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
          if (tracking) mark(id, "accepted", requestId?.(reply));
          completed = true;
        } catch (error) {
          finish(
            id,
            signal.aborted ? "cancelled" : "failed",
            latest ? { usage: latest } : {},
          );
          throw error;
        } finally {
          notifyMeasurement(onMeasure, {
            kind: "model",
            name: model,
            status: signal.aborted
              ? "cancelled"
              : completed
                ? "completed"
                : "failed",
          });
        }
        // Persist the outcome even if the host's pricing function throws.
        finish(
          id,
          signal.aborted ? "cancelled" : "completed",
          latest ? { usage: latest } : {},
        );
        if (!signal.aborted && points) {
          const value = points(latest, model);
          if (value !== undefined) settle(id, { points: value });
        }
        if (!signal.aborted && latest && price) {
          const cost = price(latest, model);
          if (cost !== undefined) settle(id, { cost });
        }
        return reply;
      },
    };
  }
  return {
    mark,
    outstanding,
    recover,
    archiveReviews(before: number) {
      amount(before);
      let count = 0;
      for (const row of records()) {
        const expired = row.reviews?.filter((e) => e.at < before);
        if (!expired?.length) continue;
        row.archivedChangeIds = [
          ...(row.archivedChangeIds ?? []),
          ...expired.map((e) => e.review.changeId),
        ];
        row.reviews = row.reviews!.filter((e) => e.at >= before);
        store.set(row.id, row);
        count += expired.length;
      }
      return count;
    },
    reconcile: (input: Review) => review(input, "reconcile"),
    correct: (input: Review) => review(input, "correct"),
    pauseRecovery(value = true) {
      paused = value;
    },
    resumeRecovery() {
      paused = false;
    },
    subscribe(fn: (entry: Audit) => unknown) {
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
      };
    },
    pointTotals,
    pointTotalsForUsers,
    wrap,
    begin,
    finish,
    settle,
    records,
    totals,
    totalsForUsers,
  };
}
export * from "./budget.js";

export interface UserWindow {
  period?: string;
  interfaceId?: string;
}
export interface UserBudget extends UserWindow {
  userId: string;
  host?: readonly Limit[];
  allowance(id: string, key: string): number | "unlimited" | undefined;
  pointsKey?: string;
  keys?: Record<"calls" | "tokens" | "cost", string>;
}

function userKey(id: string, { period, interfaceId }: UserWindow) {
  for (const part of [id, period, interfaceId]) {
    if (part !== undefined && (typeof part !== "string" || !part.trim()))
      throw Error("Invalid usage dimension");
  }
  if (!id) throw Error("Missing user ID");
  return JSON.stringify([
    "hagent:user",
    id,
    period ?? null,
    interfaceId ?? null,
  ]);
}

/** Resolve on each admission. Role membership never enters the counter key. */
export function userLimits(options: UserBudget): Limit[] {
  const {
    userId,
    period,
    interfaceId,
    keys = { calls: "calls", tokens: "tokens", cost: "cost" },
  } = options;
  const selected: Limit = { key: userKey(userId, options) };
  for (const metric of ["calls", "tokens", "cost"] as const) {
    if (!keys[metric]?.trim()) throw Error("Invalid allowance key");
    const value = options.allowance(userId, keys[metric]);
    if (value !== undefined && value !== "unlimited")
      selected[metric] = amount(value);
  }
  if (options.pointsKey !== undefined) {
    if (!options.pointsKey.trim()) throw Error("Invalid points key");
    const value = options.allowance(userId, options.pointsKey);
    if (value !== undefined && value !== "unlimited")
      selected.points = amount(value);
  }
  const tracked = new Set([userKey(userId, {})]);
  if (period) tracked.add(userKey(userId, { period }));
  if (interfaceId) tracked.add(userKey(userId, { interfaceId }));
  tracked.delete(selected.key);
  return [
    ...(options.host ?? []),
    ...Array.from(tracked, (key) => ({ key })),
    selected,
  ];
}
export * from "./settlement.js";
