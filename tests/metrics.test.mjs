import test from "node:test";
import assert from "node:assert/strict";
import { invokeTool, run } from "@hargeness/core";
import { createMetrics } from "@hargeness/metrics";
import {
  accounting,
  compactAccounting,
  createBudget,
  BudgetExceeded,
} from "@hargeness/accounting";
import { sqlite } from "@hargeness/storage-sqlite";
import { tavily, exa } from "@hargeness/tool-web-search";
import { webTools } from "../examples/web-tools.mjs";

test("Agent, direct calls, cache hits and fallback have independent counters", async () => {
  const stats = createMetrics({
    groups: [
      { by: [] },
      { by: ["user", "tool"] },
      { by: ["search"], period: "month" },
      { by: ["model"] },
    ],
    now: () => 0,
    history: true,
  });
  const onMeasure = stats.observe({ user: "u" });
  const services = [
    tavily({
      apiKey: "fake",
      onMeasure,
      fetch: async () => new Response("", { status: 429 }),
    }),
    exa({
      apiKey: "fake",
      onMeasure,
      fetch: async () => Response.json({ results: [] }),
    }),
  ];
  const budget = createBudget(
    services.map(({ id }) => ({
      key: id,
      limit: 2,
      mode: "reserve",
      unit: "requests",
    })),
  );
  const [tool] = webTools({
    services,
    budget,
    scope: "demo",
    authorize: () => true,
  });
  const args = { query: "sensitive" };
  const provider = accounting().wrap(
    {
      capabilities: { tools: true, streaming: false },
      async generate({ messages }) {
        return messages.length === 1
          ? { text: "", calls: [{ id: "a", name: tool.name, args }] }
          : { text: "done" };
      },
    },
    { limits: [{ key: "all", calls: 2 }], onMeasure },
  );
  const options = { provider, model: "m", tools: [tool], onMeasure };
  assert.equal((await run("question", options)).status, "completed");
  assert.equal((await run("again", options)).status, "failed");
  await invokeTool(tool, args, { onMeasure });
  await assert.rejects(
    invokeTool(tool, args, { onMeasure, authorize: () => false }),
  );
  await assert.rejects(invokeTool(tool, {}, { onMeasure }));
  assert.equal(
    stats.totals("tool", { tool: tool.name, user: "u" }).completed,
    2,
  );
  assert.equal(stats.totals("search").count, 2);
  assert.equal(
    stats.totals("search", { search: "tavily" }, "1970-01").failed,
    1,
  );
  assert.equal(
    stats.totals("search", { search: "exa" }, "1970-01").completed,
    1,
  );
  assert.equal(stats.totals("model", { model: "m" }).count, 2);
  assert.equal(stats.history().length, 6);
  assert.ok(!JSON.stringify(stats.history()).includes("sensitive"));
});
test("observer failures are isolated and aborted tools count once", async () => {
  const stats = createMetrics();
  const onMeasure = stats.observe();
  const tool = {
    name: "work",
    description: "",
    parameters: {},
    execute: () => 1,
  };
  for (const observer of [
    () => {
      throw Error();
    },
    async () => {
      throw Error();
    },
  ])
    assert.equal(await invokeTool(tool, {}, { onMeasure: observer }), 1);
  const c = new AbortController();
  await assert.rejects(
    invokeTool(
      {
        ...tool,
        execute() {
          c.abort();
        },
      },
      {},
      { onMeasure, signal: c.signal },
    ),
  );
  await assert.rejects(
    invokeTool(
      { ...tool, timeoutMs: 5, execute: () => new Promise(() => {}) },
      {},
      { onMeasure },
    ),
  );
  assert.deepEqual(stats.totals("tool"), {
    count: 2,
    completed: 0,
    failed: 1,
    cancelled: 1,
  });
  assert.deepEqual(stats.history(), []);
});
test("SQLite batch rollback and selectable aggregates survive reopening", () => {
  const db = sqlite(":memory:");
  try {
    const store = db.table("metrics");
    assert.throws(() =>
      store.batch([
        { id: "x", value: 1 },
        { id: "y", value: NaN },
      ]),
    );
    assert.equal(store.get("x"), undefined);
    const event = { kind: "tool", name: "x", status: "completed" };
    createMetrics({
      store,
      groups: [{ by: ["tool"] }, { by: ["tool"] }, { by: ["user"] }],
    }).record(event);
    assert.equal(store.values().length, 1);
    assert.equal(
      createMetrics({ store }).totals("tool", { tool: "x" }).count,
      1,
    );
    const onlyHistory = createMetrics({ groups: [], history: true });
    onlyHistory.record(event);
    assert.equal(onlyHistory.history().length, 1);
    assert.equal(onlyHistory.totals("tool").count, 0);
  } finally {
    db.close();
  }
});
test("compact accounting retains unresolved charges and atomically settles once", () => {
  const db = sqlite(":memory:");
  try {
    const table = db.table("charges");
    let ledger = compactAccounting(table);
    const limits = [{ key: "user", cost: 10 }, { key: "model" }];
    const a = ledger.begin("m", limits);
    ledger.finish(a, "completed", { usage: { totalTokens: 5 }, cost: 4 });
    assert.equal(ledger.records().length, 0);
    const b = ledger.begin("m", limits);
    ledger = compactAccounting(table);
    assert.equal(ledger.records()[0].status, "interrupted");
    assert.equal(ledger.totals().cost, undefined);
    assert.throws(() => ledger.begin("m", limits), BudgetExceeded);
    const batch = table.batch;
    table.batch = () => {
      throw Error("full");
    };
    assert.throws(
      () => ledger.settle(b, { usage: { totalTokens: 2 }, cost: 6 }),
      /full/,
    );
    assert.equal(ledger.totals().knownCost, 4);
    table.batch = batch;
    ledger.settle(b, { usage: { totalTokens: 2 }, cost: 6 });
    assert.throws(() => ledger.settle(b, { cost: 6 }));
    ledger = compactAccounting(table);
    assert.equal(ledger.records().length, 0);
    assert.equal(table.values().length, 3);
    for (const key of [undefined, "user", "model"]) {
      const { calls, tokens, cost } = ledger.totals(key);
      assert.deepEqual([calls, tokens, cost], [2, 7, 10]);
    }
    assert.throws(() => ledger.begin("m", limits), BudgetExceeded);
  } finally {
    db.close();
  }
});
test("accounting checks do not scan history after initialization", () => {
  const store = new Map();
  const ledger = accounting(store);
  store.values = () => assert.fail("scan");
  for (let i = 0; i < 100; i++)
    ledger.finish(
      ledger.begin("m", [{ key: "all", calls: 100 }]),
      "completed",
      { cost: 1 },
    );
  assert.equal(ledger.totals("all").cost, 100);
});
