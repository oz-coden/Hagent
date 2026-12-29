export type Value = string | number | boolean | string[];
export type Values = Record<string, Value>;
export interface Target {
  layer: string;
  id: string;
}
export type Apply = "live" | "next" | "restart";
interface Base {
  title?: string;
  layers: readonly string[];
  apply: Apply;
}
export type Field = Base &
  (
    | {
        type: "number";
        default: number;
        min: number;
        max: number;
        integer?: boolean;
        merge?: "replace" | "min";
      }
    | { type: "boolean"; default: boolean; merge?: "replace" | "and" }
    | {
        type: "string";
        default: string;
        maxLength: number;
        choices?: readonly string[];
        merge?: "replace";
      }
    | {
        type: "reference";
        default: string;
        choices: readonly string[];
        merge?: "replace";
      }
    | {
        type: "list";
        default: string[];
        maxItems: number;
        choices?: readonly string[];
        merge?: "replace" | "intersection" | "union";
      }
  );
export interface Schema {
  version: number;
  fields: Record<string, Field>;
}
export interface Snapshot {
  version: number;
  revision: number;
  values: Values;
  actor: string;
  at: number;
}
export interface Document {
  current: Snapshot;
  history: Snapshot[];
}
export interface Store {
  get(key: string): Document | undefined;
  set(key: string, document: Document): unknown;
}
export interface Change {
  target: Target;
  revision: number;
  keys: string[];
  apply: Apply[];
}
export interface Options {
  schema: Schema;
  store?: Store;
  /** Number of previous revisions. Zero disables history. */
  history: number;
  authorize(
    actor: string,
    target: Target,
    operation: "read" | "write" | "history",
  ): boolean;
  /** Validate a complete layer before commit. Throw to reject. */
  validate?(target: Target, values: Values): void;
  onError?(error: unknown): void;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid configuration");
}
function object(value: unknown) {
  check(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      [null, Object.prototype].includes(Object.getPrototypeOf(value)),
  );
}
function name(s: unknown): asserts s is string {
  check(
    typeof s === "string" &&
      !!s.trim() &&
      s === s.trim() &&
      !/[\x00-\x1f]/.test(s),
  );
}
function strings(xs: readonly string[]) {
  check(Array.isArray(xs) && new Set(xs).size === xs.length);
  for (const x of xs) name(x);
}
function natural(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}
function valid(f: Field, v: Value) {
  switch (f.type) {
    case "number":
      check(
        typeof v === "number" &&
          Number.isFinite(v) &&
          !Object.is(v, -0) &&
          v >= f.min &&
          v <= f.max &&
          (!f.integer || Number.isSafeInteger(v)),
      );
      break;
    case "boolean":
      check(typeof v === "boolean");
      break;
    case "string":
      check(
        typeof v === "string" &&
          v.length <= f.maxLength &&
          (!f.choices || f.choices.includes(v)),
      );
      break;
    case "reference":
      check(typeof v === "string" && f.choices.includes(v));
      break;
    case "list":
      check(Array.isArray(v) && v.length <= f.maxItems);
      strings(v);
      check(!f.choices || v.every((x) => f.choices!.includes(x)));
      break;
    default:
      throw Error("Unknown field type");
  }
}
function validateSchema(s: Schema) {
  check(natural(s.version) && s.version > 0);
  object(s.fields);
  for (const [key, f] of Object.entries(s.fields)) {
    name(key);
    check(!Object.hasOwn(Object.prototype, key) && key !== "prototype");
    strings(f.layers);
    check(f.layers.length && ["live", "next", "restart"].includes(f.apply));
    if (f.title !== undefined) name(f.title);
    if ("choices" in f && f.choices !== undefined) strings(f.choices);
    if (f.type === "number")
      check(
        Number.isFinite(f.min) &&
          Number.isFinite(f.max) &&
          (f.integer === undefined || typeof f.integer === "boolean"),
      );
    if (f.type === "reference") strings(f.choices);
    if (f.type === "string") check(natural(f.maxLength));
    if (f.type === "list") check(natural(f.maxItems));
    if (f.merge !== undefined && f.merge !== "replace")
      check(
        (f.merge === "min" && f.type === "number") ||
          (f.merge === "and" && f.type === "boolean") ||
          (["union", "intersection"].includes(f.merge) && f.type === "list"),
      );
    valid(f, f.default);
  }
}
function combine(field: Field, a: Value, b: Value): Value {
  switch (field.merge) {
    case "min":
      return Math.min(a as number, b as number);
    case "and":
      return Boolean(a && b);
    case "intersection":
      return (a as string[]).filter((x) => (b as string[]).includes(x));
    case "union":
      return [...new Set([...(a as string[]), ...(b as string[])])];
    default:
      return b;
  }
}
function key(t: Target) {
  name(t.layer);
  name(t.id);
  return JSON.stringify([t.layer, t.id]);
}

/** One synchronous writer per store. Targets and their order are selected by the host. */
export function config(options: Options) {
  const schema = structuredClone(options.schema),
    store = options.store ?? new Map<string, Document>();
  validateSchema(schema);
  const keep = options.history;
  check(natural(keep));
  const listeners = new Set<(change: Change) => void>();
  function report(error: unknown) {
    try {
      void Promise.resolve(options.onError?.(error)).catch(() => {});
    } catch {
      /* The configuration has already been committed. */
    }
  }
  function allow(actor: string, t: Target, op: "read" | "write" | "history") {
    name(actor);
    key(t);
    if (options.authorize(actor, { ...t }, op) !== true)
      throw Error("Configuration access denied");
  }
  function validate(t: Target, values: Values) {
    object(values);
    for (const [k, v] of Object.entries(values)) {
      check(Object.hasOwn(schema.fields, k));
      const f = schema.fields[k]!;
      check(f.layers.includes(t.layer));
      valid(f, v);
    }
    if (options.validate)
      check(options.validate({ ...t }, structuredClone(values)) === undefined);
  }
  function load(t: Target): Document {
    const state = structuredClone(store.get(key(t)));
    if (state === undefined)
      return {
        current: {
          version: schema.version,
          revision: 0,
          values: {},
          actor: "system",
          at: 0,
        },
        history: [],
      };
    check(Array.isArray(state.history));
    let previous = -1;
    for (const s of [...state.history, state.current]) {
      check(
        s.version === schema.version &&
          natural(s.revision) &&
          s.revision > previous &&
          natural(s.at),
      );
      name(s.actor);
      validate(t, s.values);
      previous = s.revision;
    }
    return state;
  }
  function read(actor: string, t: Target) {
    allow(actor, t, "read");
    return load(t).current;
  }
  function history(actor: string, t: Target) {
    allow(actor, t, "read");
    allow(actor, t, "history");
    return load(t).history;
  }
  let writing = false;
  function replace(
    actor: string,
    target: Target,
    revision: number,
    input: Values,
  ) {
    if (writing) throw Error("Recursive configuration write");
    writing = true;
    try {
      const t = { layer: target.layer, id: target.id },
        values = structuredClone(input);
      check(t.layer !== "request");
      allow(actor, t, "read");
      allow(actor, t, "write");
      const prior = load(t);
      if (prior.current.revision !== revision)
        throw Error("Stale configuration revision");
      check(natural(revision + 1));
      validate(t, values);
      const keys = Object.keys(schema.fields).filter(
        (k) =>
          JSON.stringify(prior.current.values[k]) !== JSON.stringify(values[k]),
      );
      if (!keys.length) return prior.current;
      const current = {
        version: schema.version,
        revision: revision + 1,
        actor,
        at: Date.now(),
        values,
      };
      const history = keep
        ? [...prior.history, prior.current].slice(-keep)
        : [];
      store.set(key(t), structuredClone({ current, history }));
      const change = {
        revision: current.revision,
        target: t,
        keys,
        apply: [...new Set(keys.map((k) => schema.fields[k]!.apply))],
      };
      for (const fn of [...listeners]) {
        try {
          void Promise.resolve(fn(structuredClone(change))).catch(report);
        } catch (error) {
          report(error);
        }
      }
      return current;
    } finally {
      writing = false;
    }
  }
  return {
    schema: () => structuredClone(schema),
    read,
    history,
    replace,
    restore(actor: string, t: Target, revision: number, source: number) {
      const row = history(actor, t).find((s) => s.revision === source);
      if (!row) throw Error("Unknown configuration revision");
      return replace(actor, t, revision, row.values);
    },
    subscribe(fn: (change: Change) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    resolve(actor: string, path: readonly Target[], request?: Values) {
      name(actor);
      const result: Values = Object.fromEntries(
        Object.entries(schema.fields).map(([k, f]) => [
          k,
          structuredClone(f.default),
        ]),
      );
      function apply(values: Values) {
        for (const [k, v] of Object.entries(values)) {
          const f = schema.fields[k]!;
          const combined = combine(f, result[k]!, v);
          valid(f, combined);
          result[k] = combined;
        }
      }
      for (const t of path) apply(read(actor, t).values);
      if (request !== undefined) {
        const values = structuredClone(request);
        const t = { layer: "request", id: actor };
        allow(actor, t, "write");
        validate(t, values);
        apply(values);
      }
      return result;
    },
  };
}
export * from "./console.js";
