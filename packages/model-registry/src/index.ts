export interface Model {
  /** Application-wide stable ID, independent of the Provider's request identifier. */
  id: string;
  provider: string;
  model: string;
  name: string;
  aliases?: readonly string[];
  enabled?: boolean;
  capabilities?: readonly string[];
  contextWindow?: number;
  pricing?: {
    currency: string;
    perTokens: number;
    input: number;
    output: number;
    request?: number;
    image?: number;
  };
}
export type Purpose = "select" | "default" | "fallback";
export interface Selection {
  primary: string;
  fallbacks?: readonly string[];
  require?: readonly string[];
}
export interface Options<C> {
  /** Trusted host snapshot. Called on every list, lookup and selection. */
  models: () => readonly Model[];
  allow: (context: C, model: Readonly<Model>, purpose: Purpose) => boolean;
}
function check(value: unknown): asserts value {
  if (!value) throw Error("Invalid model catalog");
}
function text(value: string) {
  check(
    typeof value === "string" &&
      value.trim() !== "" &&
      value === value.trim() &&
      !/[\x00-\x1f]/.test(value),
  );
}
function names(value: readonly string[]) {
  check(Array.isArray(value) && new Set(value).size === value.length);
  for (const name of value) text(name);
}
function positive(n: number) {
  check(Number.isSafeInteger(n) && n > 0);
}
function price(n: number) {
  check(Number.isFinite(n) && n >= 0);
}
function index(source: readonly Model[]) {
  const rows = structuredClone(source);
  check(Array.isArray(rows));
  const entries = new Map<string, Model>();
  for (const row of rows) {
    check(row && typeof row === "object" && !Array.isArray(row));
    for (const value of [row.provider, row.model, row.name, row.id])
      text(value);
    if (row.enabled !== undefined) check(typeof row.enabled === "boolean");
    if (row.contextWindow !== undefined) positive(row.contextWindow);
    if (row.aliases !== undefined) names(row.aliases);
    if (row.capabilities !== undefined) names(row.capabilities);
    if (row.pricing !== undefined) {
      const p = row.pricing;
      check(p && typeof p === "object");
      text(p.currency);
      positive(p.perTokens);
      price(p.input);
      price(p.output);
      if (p.request !== undefined) price(p.request);
      if (p.image !== undefined) price(p.image);
    }
    for (const key of [row.id, ...(row.aliases ?? [])]) {
      check(!entries.has(key));
      entries.set(key, row);
    }
  }
  return { entries, rows };
}
/** Validation is independent of any particular Provider or credential store. */
export function validateModels(models: readonly Model[]): void {
  index(models);
}
export function modelRegistry<C>(options: Options<C>) {
  function allowed(
    ctx: C,
    m: Model,
    purpose: Purpose,
    required: readonly string[],
  ) {
    return (
      m.enabled !== false &&
      required.every((x) => m.capabilities?.includes(x)) &&
      options.allow(ctx, structuredClone(m), purpose) === true
    );
  }
  function resolve(
    ctx: C,
    id: string,
    purpose: Purpose = "select",
    required: readonly string[] = [],
  ): Model {
    check(["select", "default", "fallback"].includes(purpose));
    names(required);
    const model = index(options.models()).entries.get(id);
    if (!model || !allowed(ctx, model, purpose, required))
      throw Error("Model unavailable");
    return model;
  }
  function list(ctx: C, required: readonly string[] = []) {
    names(required);
    return index(options.models()).rows.filter((m) =>
      allowed(ctx, m, "select", required),
    );
  }
  return {
    list,
    resolve,
    /** Browser-safe projection. Provider identifiers, prices and host extensions stay private. */
    choices: (ctx: C, required: readonly string[] = []) =>
      list(ctx, required).map(({ id, name }) => ({ id, name })),
    routes(ctx: C, { primary, fallbacks = [], require = [] }: Selection) {
      names(require);
      names(fallbacks);
      const { entries } = index(options.models());
      const first = entries.get(primary);
      if (!first || !allowed(ctx, first, "default", require))
        throw Error("Model unavailable");
      const result = [first];
      for (const id of fallbacks) {
        const m = entries.get(id);
        if (!m) throw Error("Model unavailable");
        if (!result.includes(m) && allowed(ctx, m, "fallback", require))
          result.push(m);
      }
      return result;
    },
  };
}
