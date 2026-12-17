export interface Measurement {
  kind: string;
  name: string;
  status: "completed" | "failed" | "cancelled";
}
export type Dimensions = Readonly<Record<string, string>>;
export interface Group {
  by: readonly string[];
  period?: "all" | "day" | "month";
}
export interface Counts {
  count: number;
  completed: number;
  failed: number;
  cancelled: number;
}
export type MetricRow =
  | { type: "counts"; counts: Counts }
  | { type: "event"; at: number; event: Measurement; dimensions: Dimensions };
export interface MetricStore {
  get(id: string): MetricRow | undefined;
  batch(changes: readonly { id: string; value: MetricRow }[]): void;
  values(): Iterable<MetricRow>;
}
export interface MetricsOptions {
  groups?: readonly Group[];
  history?: boolean;
  now?: () => number;
  store?: MetricStore;
  onError?: (error: unknown) => void;
}
function memory(): MetricStore {
  const rows = new Map<string, MetricRow>();
  return {
    get: (id) => rows.get(id),
    values: () => rows.values(),
    batch(changes) {
      for (const { id, value } of changes) rows.set(id, value);
    },
  };
}
function key(kind: string, dimensions: Dimensions, period: string) {
  return JSON.stringify([
    kind,
    period,
    Object.keys(dimensions)
      .sort()
      .map((k) => [k, dimensions[k]]),
  ]);
}
function empty(): Counts {
  return { count: 0, completed: 0, failed: 0, cancelled: 0 };
}
/** A single writer per store. Each event updates all selected groups atomically. */
export function createMetrics(options: MetricsOptions = {}) {
  const store = options.store ?? memory();
  const groups = (options.groups ?? [{ by: [] }]).map(
    ({ by, period = "all" }) => ({ by: [...new Set(by)], period }),
  );
  function read(id: string) {
    const row = store.get(id);
    if (!row) return empty();
    if (row.type !== "counts") throw Error("Invalid counter");
    return { ...row.counts };
  }
  function record(
    { kind, name, status }: Measurement,
    context: Dimensions = {},
  ) {
    const at = (options.now ?? Date.now)();
    const dimensions = { ...context, [kind]: name };
    const changes = new Map<string, MetricRow>();
    for (const { by, period } of groups) {
      if (
        !by.every(
          (k) =>
            Object.hasOwn(dimensions, k) && typeof dimensions[k] === "string",
        )
      )
        continue;
      const selected = Object.fromEntries(by.map((k) => [k, dimensions[k]!]));
      const id = key(
        kind,
        selected,
        period === "all"
          ? "all"
          : new Date(at).toISOString().slice(0, period === "day" ? 10 : 7),
      );
      if (changes.has(id)) continue;
      const counts = read(id);
      if (
        !Number.isSafeInteger(++counts.count) ||
        !Number.isSafeInteger(++counts[status])
      )
        throw RangeError("Invalid metric count");
      changes.set(id, { type: "counts", counts });
    }
    if (options.history)
      changes.set(crypto.randomUUID(), {
        type: "event",
        at,
        event: { kind, name, status },
        dimensions,
      });
    if (changes.size)
      store.batch(Array.from(changes, ([id, value]) => ({ id, value })));
  }
  return {
    record,
    observe(context: Dimensions = {}) {
      const tags = { ...context };
      return (event: Measurement) => {
        try {
          record(event, tags);
        } catch (error) {
          try {
            void Promise.resolve(options.onError?.(error)).catch(() => {});
          } catch {
            // Observers never affect the measured operation.
          }
        }
      };
    },
    totals(kind: string, dimensions: Dimensions = {}, period = "all") {
      return read(key(kind, dimensions, period));
    },
    totalsForUsers(
      kind: string,
      ids: Iterable<string>,
      dimensions: Dimensions = {},
      period = "all",
    ) {
      const result = empty();
      for (const user of new Set(ids)) {
        const row = read(key(kind, { ...dimensions, user }, period));
        for (const field of Object.keys(result) as (keyof Counts)[]) {
          if (!Number.isSafeInteger((result[field] += row[field])))
            throw RangeError("Invalid metric count");
        }
      }
      return result;
    },
    history() {
      return Array.from(store.values())
        .filter((row) => row.type === "event")
        .map((row) => structuredClone(row));
    },
  };
}
