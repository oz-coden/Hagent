import type { Charge, Report } from "./index.js";
export type Metric = "cost" | "points" | "tokens";
export type Estimate = Partial<Record<Metric, number>>;
export interface Tracking {
  operationId: string;
  provider?: string;
  requestId?: string;
  estimate?: Estimate;
}
export type Submission = "unsent" | "sending" | "accepted" | "unknown";
export interface Values extends Estimate {
  input?: number;
  output?: number;
}
export interface Review {
  id: string;
  changeId: string;
  actor: string;
  reason: string;
  source: "manual" | "provider" | "import";
  /** Required for replacing confirmed numbers. */
  revision?: number;
  values: Values;
  submission?: "unsent" | "accepted";
  requestId?: string;
}
export interface Audit {
  at: number;
  action: "correct" | "reconcile";
  review: Review;
  before: Values;
  after: Values;
  delta: Values;
  previousSubmission?: Submission;
}
export type Unresolved =
  | "block"
  | "reserve"
  | "allow"
  | ((context: {
      key: string;
      metric: Metric;
      known: number;
      missing: number;
      estimates: readonly (number | undefined)[];
      incoming?: number;
      limit: number;
    }) => boolean);
export interface RecoveryOptions {
  recalculatePoints?(entry: Charge, review: Review): number | undefined;
  authorize?(review: Review, action: "correct" | "reconcile"): boolean;
  audit?(entry: Audit): unknown;
  maxUnknown?: number;
  overdueMs?: number;
  onOverdue?(ids: string[]): unknown;
}
export function nonnegative(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw RangeError("Invalid unit count");
  return n;
}
export function snapshot(row: Charge): Values {
  const { totalTokens, inputTokens, outputTokens } = row.usage ?? {};
  return {
    ...(row.cost !== undefined && { cost: row.cost }),
    ...(row.points !== undefined && { points: row.points }),
    ...(inputTokens !== undefined && { input: inputTokens }),
    ...(outputTokens !== undefined && { output: outputTokens }),
    ...(totalTokens !== undefined
      ? { tokens: totalTokens }
      : inputTokens !== undefined && outputTokens !== undefined
        ? { tokens: nonnegative(inputTokens + outputTokens) }
        : {}),
  };
}
export function difference(before: Values, after: Values) {
  const changes: Values = {};
  for (const k of Object.keys(after) as (keyof Values)[])
    if (before[k] !== after[k]) changes[k] = after[k]! - (before[k] ?? 0);
  return changes;
}
export function validateReview(input: Review): Review {
  const {
    id,
    changeId,
    actor,
    reason,
    source,
    revision,
    submission,
    requestId,
    values,
  } = input;
  for (const item of [id, changeId, actor, reason])
    if (typeof item !== "string" || !item.trim())
      throw Error("Invalid review identity");
  if (!["provider", "manual", "import"].includes(source))
    throw Error("Invalid source");
  if (revision !== undefined) nonnegative(revision);
  if (
    submission !== undefined &&
    submission !== "unsent" &&
    submission !== "accepted"
  )
    throw Error("Invalid submission");
  if (
    requestId !== undefined &&
    (typeof requestId !== "string" || !requestId.trim())
  )
    throw Error("Invalid request id");
  if (
    !values ||
    typeof values !== "object" ||
    Array.isArray(values) ||
    (!Object.keys(values).length && !submission && !requestId)
  )
    throw Error("Missing review");
  const clean: Values = {};
  for (const [k, n] of Object.entries(values)) {
    if (!["input", "output", "tokens", "points", "cost"].includes(k))
      throw Error("Invalid metric");
    clean[k as keyof Values] = nonnegative(n);
  }
  if ((clean.input === undefined) !== (clean.output === undefined))
    throw Error("Supply both input and output");
  if (
    clean.input !== undefined &&
    clean.tokens !== undefined &&
    clean.input + clean.output! !== clean.tokens
  )
    throw Error("Inconsistent token count");
  return {
    id,
    changeId,
    actor,
    reason,
    source,
    values: clean,
    ...(submission && { submission }),
    ...(requestId && { requestId }),
    ...(revision !== undefined && { revision }),
  };
}
export function report(v: Values): Report {
  const { input, output, tokens, cost, points } = v;
  return {
    ...(cost !== undefined && { cost }),
    ...(points !== undefined && { points }),
    ...(input !== undefined
      ? {
          usage: {
            inputTokens: input,
            outputTokens: output!,
            totalTokens: nonnegative(input + output!),
          },
        }
      : tokens !== undefined
        ? { usage: { totalTokens: tokens } }
        : {}),
  };
}
export function observe<T>(
  listener: ((entry: T) => unknown) | undefined,
  event: T,
) {
  try {
    Promise.resolve(listener?.(structuredClone(event))).catch(() => {});
  } catch {
    /* Recording is independent from optional observers. */
  }
}
/** A narrow, unquoted CSV format. Use a host decoder for vendor exports. */
export function decodeReviews(
  text: string,
  format: "csv" | "json",
  actor: string,
  reason: string,
): Review[] {
  let entries;
  if (format === "json") entries = JSON.parse(text);
  else {
    const [header, ...lines] = text.trim().split(/\r?\n/);
    if (header !== "id,changeId,tokens,cost,points")
      throw Error("Unexpected CSV header");
    entries = lines.map((line) => {
      const fields = line.split(",");
      if (fields.length !== 5 || line.includes('"')) throw Error("Invalid CSV");
      const values: Values = {};
      for (const [i, key] of (
        ["tokens", "cost", "points"] as const
      ).entries()) {
        const field = fields[i + 2]!;
        if (!field) continue;
        if (!/^\d+$/.test(field)) throw Error("Invalid numeric field");
        values[key] = nonnegative(Number(field));
      }
      return { id: fields[0], changeId: fields[1], values };
    });
  }
  if (!Array.isArray(entries)) throw Error("Expected a list");
  return entries.map((item) =>
    validateReview({ ...item, actor, reason, source: "import" }),
  );
}
