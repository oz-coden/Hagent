import { isDeepStrictEqual } from "node:util";
import type { Evidence, Usage } from "hargeness";
import { check, named, natural } from "./database.js";

type Cost = NonNullable<Usage["cost"]>;
const counters = ["input", "output", "cached", "reasoning"] as const;

function amount(cost: Cost) {
  check(
    typeof cost.currency === "string" &&
      /^[A-Z]{3}$/.test(cost.currency) &&
      typeof cost.amount === "string" &&
      /^\d{1,12}(\.\d{1,120})?$/.test(cost.amount),
  );
  const [whole, fraction = ""] = cost.amount.split(".");
  return [String(Number(whole)), fraction.replace(/0+$/, "")] as const;
}
export function micros(cost: Cost) {
  check(cost.currency === "USD");
  const [whole, fraction] = amount(cost);
  const n =
    Number(whole) * 1000000 +
    Number(fraction.padEnd(6, "0").slice(0, 6)) +
    Number(fraction.length > 6);
  check(natural(n));
  return n;
}
function sameCost(a: Cost, b: Cost) {
  return a.currency === b.currency && isDeepStrictEqual(amount(a), amount(b));
}
export function sameReceipt(a: Evidence, b: Evidence) {
  const x = a.usage,
    y = b.usage;
  return (
    !a.conflict &&
    !b.conflict &&
    a.charge === b.charge &&
    a.actualModel === b.actualModel &&
    a.supplier === b.supplier &&
    x?.input != null &&
    x.output != null &&
    x.cost != null &&
    y?.cost != null &&
    sameCost(x.cost, y.cost) &&
    counters.every((k) => x[k] === y[k]) &&
    isDeepStrictEqual(x.details ?? {}, y.details ?? {})
  );
}

// Observations may advance a cumulative counter. A receipt may only fill
// gaps. Never let null, or a conflicting update, erase an earlier fact.
export function mergeEvidence(
  old: Evidence,
  next: Evidence,
  confirm: boolean,
): Evidence {
  check(["possible", "reported", "none"].includes(next.charge));
  if (next.usage !== undefined)
    check(
      next.usage !== null &&
        typeof next.usage === "object" &&
        !Array.isArray(next.usage),
    );
  const merged = structuredClone(old);
  if (confirm && merged.conflict === "duplicate-generation")
    delete merged.conflict; // Re-evaluate against the current canonical row.
  let conflict = merged.conflict ?? next.conflict;
  for (const k of ["generation", "supplier", "actualModel", "proof"] as const) {
    const value = next[k];
    if (value === undefined) continue;
    check(named(value));
    if (old[k] !== undefined && old[k] !== value) conflict ??= k;
    else merged[k] = value;
  }
  const usage: Usage = {
    input: null,
    output: null,
    cached: null,
    reasoning: null,
    cost: null,
    ...merged.usage,
  };
  for (const k of counters) {
    const value = next.usage?.[k],
      previous = usage[k];
    if (value == null) continue;
    check(natural(value));
    if (
      previous != null &&
      (value < previous || (confirm && value !== previous))
    )
      conflict ??= k;
    else usage[k] = value;
  }
  if (next.usage?.details != null) {
    const details = next.usage.details;
    check(typeof details === "object" && !Array.isArray(details));
    const combined = { ...usage.details };
    usage.details = combined;
    for (const [k, v] of Object.entries(details)) {
      check(named(k) && natural(v));
      const prior = combined[k];
      if (
        prior != null &&
        (typeof prior !== "number" || v < prior || (confirm && v !== prior))
      )
        conflict ??= "details";
      else combined[k] = v;
    }
  }
  const cost = next.usage?.cost;
  if (cost != null) {
    amount(cost);
    if (usage.cost && !sameCost(usage.cost, cost)) conflict ??= "cost";
    else usage.cost ??= { currency: cost.currency, amount: cost.amount };
  }
  if (
    (old.charge === "none" && next.charge === "reported") ||
    (old.charge === "reported" && next.charge === "none")
  )
    conflict ??= "charge";
  if (
    (old.charge === "none" || next.charge === "none") &&
    (cost || usage.cost)
  ) {
    const c = cost ?? usage.cost!;
    if (c.currency !== "USD" || micros(c) !== 0) conflict ??= "charge";
  }
  if (next.charge === "none" && next.proof) merged.charge = "none";
  else if (next.charge === "reported") merged.charge = next.charge;
  if (usage.cost && usage.cost.currency !== "USD") conflict ??= "currency";
  if (conflict !== undefined) {
    check(!confirm && named(conflict));
    merged.conflict = conflict;
  }
  merged.usage = usage;
  return merged;
}
