import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "@hagent/config";
import { sqlite } from "@hagent/storage-sqlite";
import { modelRegistry, validateModels } from "@hagent/model-registry";
import { workspace } from "@hagent/instructions";

const host = { layer: "host", id: "default" };
const user = { layer: "profile", id: "u" };
const common = { layers: ["host", "profile", "request"], apply: "next" };
const schema = {
  version: 1,
  fields: {
    model: { ...common, type: "string", maxLength: 50, default: "basic" },
    tools: {
      ...common,
      type: "list",
      maxItems: 4,
      default: ["a", "b"],
      merge: "intersection",
    },
    max: {
      ...common,
      type: "number",
      min: 0,
      max: 100,
      integer: true,
      default: 100,
      merge: "min",
    },
    enabled: { ...common, type: "boolean", default: true, merge: "and" },
    notes: {
      ...common,
      type: "list",
      maxItems: 3,
      default: [],
      merge: "union",
    },
    key: {
      type: "reference",
      layers: ["host"],
      apply: "restart",
      choices: ["primary", "backup"],
      default: "primary",
    },
  },
};
const opts = {
  schema,
  history: 2,
  authorize: (actor, t, op) =>
    actor === "root" || op === "read" || t.id === actor,
};
test("config reports rejected subscribers and isolates error handler failures", async () => {
  const errors = [], seen = [];
  const c = config({
    ...opts,
    async onError(error) {
      errors.push(error.message);
      throw Error("reporting failed");
    },
  });
  c.subscribe(async () => { throw Error("async subscriber"); });
  c.subscribe(() => { throw Error("sync subscriber"); });
  c.subscribe(change => seen.push(change.revision));
  assert.equal(c.replace("root", host, 0, {max: 40}).revision, 1);
  assert.deepEqual(seen, [1]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, ["sync subscriber", "async subscriber"]);
  assert.equal(c.read("root", host).values.max, 40);
});

test("layers restrict tools, booleans and cost; request changes never persist", () => {
  const c = config(opts);
  c.replace("root", host, 0, {
    tools: ["b"],
    max: 40,
    enabled: false,
    notes: ["a"],
    key: "backup",
  });
  c.replace("u", user, 0, {
    model: "other",
    max: 60,
    tools: ["b", "a"],
    notes: ["a", "b"],
  });
  assert.deepEqual(
    c.resolve("u", [host, user], { enabled: true, model: "one" }),
    {
      tools: ["b"],
      max: 40,
      enabled: false,
      notes: ["a", "b"],
      key: "backup",
      model: "one",
    },
  );
  assert.equal(c.resolve("u", [host, user]).model, "other");
  assert.throws(() => c.replace("u", { layer: "request", id: "u" }, 0, {}));
  assert.throws(() => c.resolve("u", [host], { key: "primary" }));
  assert.throws(() => c.resolve("u", [host, user], { notes: ["c", "d"] }));
});
test("invalid and stale writes never commit or publish, listeners receive no values", () => {
  const c = config(opts),
    events = [];
  c.subscribe(() => {
    throw Error("observer");
  });
  const off = c.subscribe((e) => events.push(e));
  for (const v of [
    { foo: true },
    { max: NaN },
    { max: 0.5 },
    { max: 101 },
    { max: -1 },
    { model: null },
    { tools: ["a", "a"] },
    { enabled: 1 },
    { key: "not-a-reference" },
    JSON.parse('{"__proto__":"x"}'),
  ])
    assert.throws(() => c.replace("root", host, 0, v));
  assert.throws(() => c.replace("u", host, 0, { enabled: false }));
  assert.throws(() => c.replace("u", user, 0, { key: "backup" }));
  const value = c.replace("root", host, 0, { key: "backup", tools: ["a"] });
  value.values.tools.push("b");
  assert.deepEqual(c.read("root", host).values.tools, ["a"]);
  assert.throws(() => c.replace("root", host, 0, {}), /Stale/);
  assert.deepEqual(events, [
    {
      revision: 1,
      target: host,
      keys: ["tools", "key"],
      apply: ["next", "restart"],
    },
  ]);
  off();
  c.replace("root", host, 1, {});
  assert.equal(events.length, 1);
});
test("SQLite history, conflict detection, version guard and bounded rollback", () => {
  const db = sqlite(":memory:");
  try {
    const store = db.table("settings");
    const c = config({ ...opts, store });
    for (let i = 0; i < 3; i++) c.replace("root", host, i, { max: i });
    const restored = config({ ...opts, store });
    assert.deepEqual(
      restored.history("root", host).map((x) => x.revision),
      [1, 2],
    );
    assert.throws(() => restored.history("u", host));
    assert.throws(() => restored.restore("root", host, 3, 0));
    assert.equal(restored.restore("root", host, 3, 1).revision, 4);
    assert.equal(c.read("root", host).values.max, 0);
    assert.throws(() =>
      config({ ...opts, store, schema: { ...schema, version: 2 } }).read(
        "root",
        host,
      ),
    );
  } finally {
    db.close();
  }
});
test("live authorization, write errors, schema snapshots and no mutation through reads", () => {
  let ok = true;
  const store = new Map();
  const c = config({ ...opts, store, authorize: () => ok });
  c.schema().fields.max.default = 1;
  assert.equal(c.resolve("root", [host]).max, 100);
  let events = 0;
  c.subscribe(() => events++);
  store.set = () => {
    throw Error("disk");
  };
  assert.throws(() => c.replace("root", host, 0, { model: "other" }), /disk/);
  assert.equal(events, 0);
  ok = false;
  assert.throws(() => c.resolve("root", [host]));
  assert.throws(() =>
    config({
      ...opts,
      schema: {
        version: 1,
        fields: { x: { ...schema.fields.max, merge: "union" } },
      },
    }),
  );
});
const a = {
  id: "a",
  provider: "p",
  model: "m",
  name: "One",
  aliases: ["one"],
  capabilities: ["text"],
  pricing: { currency: "USD", perTokens: 1000, input: 0, output: 1 },
};
const b = {
  id: "b",
  provider: "p2",
  model: "m",
  name: "Two",
  capabilities: ["text", "images"],
};
test("a single namespace for aliases and IDs; malformed prices and context sizes rejected", () => {
  for (const rows of [
    [a, a],
    [a, { ...b, id: "one" }],
    [{ ...a, enabled: "no" }],
    [{ ...a, pricing: { ...a.pricing, input: Infinity } }],
    [{ ...b, contextWindow: -1 }],
    [{ ...b, capabilities: ["text", "text"] }],
  ]) {
    assert.throws(() => validateModels(rows));
  }
});
test("catalog integrates with workspace without exposing routes; permissions rechecked", () => {
  let allowed = true;
  const models = [a, b, { ...b, id: "off", enabled: false }];
  const r = modelRegistry({
    models: () => models,
    allow: (user, m) => m.id === "a" || (allowed && user === "member"),
  });
  const ws = workspace({
    catalog: (user) => ({ models: r.choices(user), tools: [] }),
  });
  assert.deepEqual(ws.read("member").catalog.models, [
    { id: "a", name: "One" },
    { id: "b", name: "Two" },
  ]);
  assert.equal(r.resolve("member", "one").id, "a");
  assert.throws(() => r.resolve("member", "off"));
  assert.deepEqual(r.list("member", ["images"]), [b]);
  const plan = { primary: "a", fallbacks: ["one", "b", "off"] };
  assert.deepEqual(r.routes("member", plan), [a, b]);
  allowed = false;
  assert.throws(() => r.resolve("member", "b"));
  assert.deepEqual(r.routes("member", plan), [a]);
  assert.throws(() => r.routes("member", { ...plan, require: ["images"] }));
  r.resolve("member", "one").aliases.push("extra");
  assert.throws(() => r.resolve("member", "extra"));
  models[0] = { ...a, enabled: false };
  assert.throws(() => r.resolve("member", "a"));
});
