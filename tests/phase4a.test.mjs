import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defineTool,
  invokeTool,
  tryInvokeTool,
  run,
  ToolError,
} from "@hargeness/core";
import { createBudget } from "@hargeness/accounting";
import { sqlite } from "@hargeness/storage-sqlite";
const weather = defineTool({
  name: "weather",
  description: "forecast",
  parameters: {
    type: "object",
    required: ["city"],
    properties: { city: { type: "string" } },
  },
  outputSchema: { type: "object", required: ["rain"] },
  execute() {
    return { rain: 50 };
  },
  toModel: ({ rain }) => rain + "%",
});
const request = (names, tools, options = {}) =>
  run("forecast", {
    model: "test",
    maxTurns: 2,
    maxCalls: 10,
    tools,
    toolErrors: "return",
    provider: {
      capabilities: { streaming: false, tools: true },
      async generate({ messages }) {
        if (messages.at(-1).role === "tool") return { text: "done" };
        return {
          text: "",
          calls: names.map((name, i) => ({
            name,
            id: String(i),
            args: name === "invalid" ? {} : { city: "Yokohama" },
          })),
        };
      },
    },
    ...options,
  });
test("direct values remain typed, model output is separate and validation is shared", async () => {
  assert.deepEqual(await invokeTool(weather, { city: "Tokyo" }), { rain: 50 });
  assert.equal(
    (await tryInvokeTool(weather, {})).error.code,
    "INVALID_ARGUMENTS",
  );
  assert.equal(
    (
      await tryInvokeTool(
        { ...weather, execute: () => ({}) },
        { city: "Tokyo" },
      )
    ).error.code,
    "INVALID_OUTPUT",
  );
  assert.equal(
    (
      await tryInvokeTool(
        weather,
        { city: "Tokyo" },
        { authorize: () => false },
      )
    ).error.code,
    "DENIED",
  );
  const { toModel, ...json } = weather;
  const r = await request(["weather"], [json]);
  assert.deepEqual(JSON.parse(r.messages.at(-2).text), { rain: 50 });
});
test("recoverable failures keep ordered IDs, hide private errors and count calls", async () => {
  const names = ["missing", "denied", "invalid", "thrown", "public", "weather"];
  let executed = 0;
  const tools = names.slice(1).map((name) => ({
    ...weather,
    name,
    execute() {
      executed++;
      if (name === "public")
        throw new ToolError({ code: "HTTP", message: "503", retryable: true });
      if (name === "thrown") throw Error("private key");
      return { rain: 50 };
    },
  }));
  const r = await request(names, tools, {
    authorize: (c) => c.name !== "denied",
  });
  assert.equal(r.status, "completed");
  assert.equal(r.calls, 6);
  assert.equal(executed, 3);
  const outputs = r.messages.filter((m) => m.role === "tool");
  assert.deepEqual(
    outputs.map((m) => m.id),
    ["0", "1", "2", "3", "4", "5"],
  );
  assert.deepEqual(
    outputs.slice(0, 5).map((m) => JSON.parse(m.text).error.code),
    ["UNKNOWN_TOOL", "DENIED", "INVALID_ARGUMENTS", "TOOL_FAILED", "HTTP"],
  );
  assert.equal(outputs.at(-1).text, "50%");
  assert.ok(!JSON.stringify(outputs).includes("private key"));
  const limited = await request(names, tools, { maxCalls: 5 });
  assert.equal(limited.status, "limited");
  assert.equal(executed, 3);
});
test("timeout reports unknown outcome, cancellation terminates the run", async () => {
  const slow = {
    ...weather,
    timeoutMs: 10,
    execute: () => new Promise(() => {}),
  };
  const r = await request(["weather"], [slow]);
  assert.equal(JSON.parse(r.messages.at(-2).text).error.code, "TIMEOUT");
  const ac = new AbortController();
  assert.equal(
    (
      await request(
        ["weather"],
        [
          {
            ...slow,
            execute() {
              ac.abort();
            },
          },
        ],
        { signal: ac.signal },
      )
    ).status,
    "cancelled",
  );
});
const rules = [
  {
    key: "global",
    limit: 10,
    unit: "credits",
    period: "month",
    mode: "reserve",
    thresholds: [0.5],
  },
  { key: "user", limit: 4, unit: "requests", mode: "current" },
];
test("all scopes commit together; rejection and malformed settlement leave no partial changes", () => {
  const events = [];
  const b = createBudget(rules, {
    onEvent(e) {
      events.push(e.type);
      throw Error("observer");
    },
  });
  const first = b.reserve({ global: 7, user: 1 });
  assert.equal(b.reserve({ global: 4 }).ok, false);
  assert.throws(() => b.settle(first.id, { global: 5, user: -1 }));
  assert.equal(b.balances()[0].held, 7);
  b.settle(first.id, { global: 5, user: 5 });
  assert.equal(b.reserve({ global: 1, user: 1 }).key, "user");
  assert.equal(b.balances()[0].held, 0);
  const last = b.reserve({ global: 5 });
  b.settle(last.id, { global: 5 });
  assert.throws(() => b.release(last.id));
  assert.deepEqual(events, [
    "rejected",
    "threshold",
    "threshold",
    "exhausted",
    "rejected",
    "threshold",
    "exhausted",
  ]);
});
test("SQLite retains unknown costs and threshold flags; late charges use original month", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "budget-"));
  const file = join(dir, "test.db");
  let db = sqlite(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = Date.UTC(2026, 11, 31);
  const events = [];
  const open = () =>
    createBudget(rules, {
      store: db.table("budget"),
      now: () => now,
      onEvent: (e) => events.push(e.type),
    });
  let b = open();
  b.settle(b.reserve({ global: 5 }).id, { global: 5 });
  const id = b.reserve({ global: 4 }).id;
  db.close();
  db = sqlite(file);
  b = open();
  assert.equal(b.pending()[0].id, id);
  b.settle(b.reserve({ global: 1 }).id, { global: 1 });
  now += 86400000;
  assert.equal(b.reserve({ global: 7 }).ok, false);
  const next = b.reserve({ global: 6 });
  b.release(next.id);
  b.settle(id, { global: 3 });
  assert.equal(b.balances()[0].used, 0);
  assert.equal(b.history()[0].used, 9);
  assert.deepEqual(events, ["threshold", "rejected", "reset"]);
});

test("period boundaries, custom windows, observer rejection and store failures", async () => {
  let now = Date.UTC(2026, 11, 13, 23, 59);
  const store = new Map();
  const b = createBudget(
    [
      "day",
      "week",
      "never",
      (t) => String(Math.floor(t / 60000)),
      { start: now, end: now + 120000 },
    ].map((period, i) => ({
      period,
      key: String(i),
      limit: 1,
      mode: "reserve",
      unit: "calls",
    })),
    {
      now: () => now,
      store,
      onEvent: async () => {
        throw Error("offline");
      },
    },
  );
  const all = { 0: 1, 1: 1, 2: 1, 3: 1, 4: 1 };
  b.settle(b.reserve(all).id, all);
  now += 60000;
  assert.deepEqual(
    b.balances().map((v) => v.used),
    [0, 0, 1, 0, 1],
  );
  const saved = structuredClone(store);
  store.set = () => {
    throw Error("disk full");
  };
  assert.throws(() => b.reserve({ 0: 1, 1: 1 }), /disk full/);
  assert.deepEqual(store.get("budget"), saved.get("budget"));
  now += 60000;
  assert.throws(() => b.reserve({ 4: 1 }), /Outside/);
});

test("another Core instance preserves only explicitly public Tool errors", async () => {
  const other = await import(
    new URL("../packages/core/dist/tools.js?second", import.meta.url)
  );
  assert.notEqual(other.ToolError, ToolError);
  const detail = { code: "BUSY", message: "Busy", retryable: true };
  const tool = (error) => ({
    name: "sample",
    description: "",
    parameters: {},
    execute() {
      throw error;
    },
  });
  assert.deepEqual(
    await tryInvokeTool(
      tool(new other.ToolError({ ...detail, extra: "private" })),
      {},
    ),
    { ok: false, error: detail },
  );
  const ordinary = Object.assign(Error("private"), { failure: detail });
  assert.equal(
    (await tryInvokeTool(tool(ordinary), {})).error.code,
    "TOOL_FAILED",
  );
});
