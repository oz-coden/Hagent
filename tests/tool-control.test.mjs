import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { invokeTool, tryInvokeTool, run, ToolError } from "@hagent/core";
import { toolControl, sqliteStore, memoryStore } from "@hagent/tool-control";

const tool = {
  name: "notify",
  description: "Send",
  parameters: { type: "object" },
  sideEffect: "non-idempotent",
  execute: () => 1,
};
const setup = (defaults, config = {}) =>
  toolControl({ namespace: "alice", pollMs: 2, defaults, ...config });
const code = (expected) => (e) => e.failure?.code === expected;
const operation = { deduplicate: "operation" };
test("steering after reservation skips the batch but never overrides a denial", async () => {
  for (const deny of [false, true]) {
    const instructions = [], events = [];
    let reserved = false, executed = 0;
    const control = setup({ resource: "slot" }, {
      async onReserved() {
        reserved = true;
        instructions.push("use another destination");
      },
    });
    const result = await run("send", {
      control: control.control,
      authorize: () => !(reserved && deny),
      takeInstructions: () => instructions.splice(0),
      onEvent: event => events.push(event),
      model: "fake",
      maxTurns: 2,
      maxCalls: 2,
      tools: [{ ...tool, execute: () => ++executed }],
      provider: {
        capabilities: { tools: true, streaming: false },
        async generate({ messages }) {
          if (messages.length === 1) return {
            text: "",
            calls: ["a", "b"].map(id => ({ id, name: tool.name, args: {} })),
          };
          return { text: messages.at(-1).text };
        },
      },
    });
    assert.equal(executed, 0);
    assert.deepEqual(await control.inspect(), []);
    if (deny) {
      assert.equal(result.status, "failed");
      assert.equal(result.error.failure.code, "DENIED");
      assert.equal(result.turns, 1);
      continue;
    }
    assert.equal(result.status, "completed");
    assert.equal(result.text, "use another destination");
    assert.equal(result.calls, 0);
    const replies = result.messages.filter(m => m.role === "tool");
    assert.deepEqual(replies.map(m => m.id), ["a", "b"]);
    for (const m of replies) assert.match(m.text, /^Not executed/);
    const ends = events.filter(e => e.type === "tool-end");
    assert.deepEqual(ends.map(e => [e.call.id, e.skipped]), [["a", true]]);
  }
});

test("host operation survives different provider IDs, never reaches model", async () => {
  let count = 0,
    turn = 0;
  const opts = setup(operation, { operationId: "sensitive-id" });
  const result = await run("send", {
    ...opts,
    model: "fake",
    toolErrors: "return",
    tools: [{ ...tool, execute: () => ++count }],
    provider: {
      capabilities: { tools: true, streaming: false },
      async generate({ messages, tools }) {
        assert.doesNotMatch(JSON.stringify([messages, tools]), /sensitive-id/);
        return ++turn < 3
          ? {
              text: "",
              calls: [{ name: "notify", args: {}, id: String(turn) }],
            }
          : { text: "ok" };
      },
    },
  });
  assert.equal(result.status, "completed");
  assert.equal(count, 1);
  assert.match(
    result.messages.filter((m) => m.role === "tool")[1].text,
    /DUPLICATE/,
  );
  await assert.rejects(invokeTool(tool, {}, opts), code("DUPLICATE"));
  await assert.rejects(
    invokeTool(tool, { a: 1 }, opts),
    code("OPERATION_CONFLICT"),
  );
});
test("separate requests and audiences, enforcement and canonical arguments", async () => {
  const store = memoryStore();
  for (const [namespace, operationId] of [
    ["alice", "1"],
    ["alice", "2"],
    ["bob", "1"],
  ]) {
    const c = setup(
      { deduplicate: "none" },
      {
        namespace,
        operationId,
        store,
        tools: { notify: { deduplicate: "none" } },
        enforce: operation,
      },
    );
    await invokeTool(tool, { a: 1, b: 2 }, c);
    await assert.rejects(
      invokeTool(tool, { b: 2, a: 1 }, c),
      code("DUPLICATE"),
    );
  }
  const c = setup(
    { deduplicate: "none" },
    { effects: { "non-idempotent": { deduplicate: "arguments" } } },
  );
  await invokeTool(tool, { a: 1, b: 2 }, c);
  await assert.rejects(invokeTool(tool, { b: 2, a: 1 }, c), code("DUPLICATE"));
  await assert.rejects(
    invokeTool(tool, {}, setup(operation)),
    /Missing control key/,
  );
});
test("join shares only a live result, rechecks access and isolates objects", async () => {
  const c = setup({ deduplicate: "arguments", duplicate: "join" });
  const gate = Promise.withResolvers();
  let calls = 0,
    checks = 0;
  const t = {
    ...tool,
    execute: async () => {
      calls++;
      await gate.promise;
      return { n: 1 };
    },
  };
  const a = invokeTool(t, {}, c),
    b = invokeTool(t, {}, c);
  const denied = invokeTool(t, {}, { ...c, authorize: () => ++checks === 1 });
  await delay(5);
  gate.resolve();
  await assert.rejects(denied, code("DENIED"));
  const [v, w] = await Promise.all([a, b]);
  assert.equal(calls, 1);
  assert.deepEqual(v, w);
  assert.notEqual(v, w);
  await assert.rejects(invokeTool(t, {}, c), code("DUPLICATE"));
  assert.equal("result" in (await c.inspect())[0], false);
});
test("queue reauthorizes, cancellation, busy and deadline never execute", async () => {
  const store = memoryStore();
  const t = { ...tool, concurrencyKey: "file" };
  const gate = Promise.withResolvers(),
    entered = Promise.withResolvers();
  const c = setup({}, { store });
  const first = invokeTool(
    {
      ...t,
      execute: () => {
        entered.resolve();
        return gate.promise;
      },
    },
    {},
    c,
  );
  await entered.promise;
  await assert.rejects(
    invokeTool(t, {}, setup({ wait: "reject" }, { store })),
    code("BUSY"),
  );
  await assert.rejects(
    invokeTool(t, {}, setup({ wait: 3 }, { store })),
    code("WAIT_TIMEOUT"),
  );
  const abort = new AbortController();
  const canceled = invokeTool(t, {}, { ...c, signal: abort.signal });
  await delay(3);
  abort.abort();
  await assert.rejects(canceled, { name: "AbortError" });
  let enabled = true,
    calls = 0;
  const second = invokeTool(
    { ...t, execute: () => calls++ },
    {},
    { ...c, authorize: () => enabled },
  );
  await delay(4);
  enabled = false;
  gate.resolve();
  await first;
  await assert.rejects(second, code("DENIED"));
  assert.equal(calls, 0);
  assert.deepEqual(await c.inspect(), []);
});
test("dynamic resources have independent concurrency budgets", async () => {
  const c = setup({ resource: (r) => r.call.args.path, limit: 2 });
  let peak = 0,
    busy = 0;
  const t = {
    ...tool,
    execute: async () => {
      busy++;
      peak = Math.max(peak, busy);
      await delay(10);
      busy--;
      return 1;
    },
  };
  await Promise.all(
    Array.from({ length: 6 }, () => invokeTool(t, { path: "x" }, c)),
  );
  assert.equal(peak, 2);
  const gate = Promise.withResolvers();
  const a = invokeTool(
    { ...tool, execute: () => gate.promise },
    { path: "a" },
    c,
  );
  await invokeTool(tool, { path: "b" }, c);
  gate.resolve();
  await a;
});
test("SQLite preserves unknown outcome and resource across reopen, explicit reconciliation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "control-"));
  const path = join(dir, "db");
  let db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const make = (operationId) =>
    setup(
      { ...operation, resource: "file", saveResult: true, duplicate: "reuse" },
      { store: sqliteStore(db), operationId },
    );
  const gate = Promise.withResolvers();
  const c = make("one");
  const args = { text: "confidential-payload" };
  await assert.rejects(
    invokeTool({ ...tool, timeoutMs: 5, execute: () => gate.promise }, args, c),
    code("TIMEOUT"),
  );
  const [row] = await c.inspect();
  assert.equal(row.state, "unknown");
  assert.doesNotMatch(
    db.prepare("select record from hagent_tool_operations").get().record,
    /confidential-payload/,
  );
  db.close();
  db = new DatabaseSync(path);
  const next = make("one");
  await assert.rejects(invokeTool(tool, args, next), code("OUTCOME_UNKNOWN"));
  await assert.rejects(
    invokeTool(tool, args, make("two")),
    code("OUTCOME_UNKNOWN"),
  );
  gate.resolve();
  await next.resolve(row.id, "not-executed");
  assert.equal(await invokeTool(tool, args, next), 1);
  db.close();
  db = new DatabaseSync(path);
  assert.equal(
    await invokeTool({ ...tool, execute: () => 2 }, args, make("one")),
    1,
  );
  let checks = 0;
  await assert.rejects(
    invokeTool(tool, args, { ...make("one"), authorize: () => ++checks === 1 }),
    code("DENIED"),
  );
});
test("non-execution permits retry, unknown survives pruning, custom keys and expiry", async () => {
  const c = setup(
    { deduplicate: (r) => r.call.args.key, retainMs: 10 },
    { maxRecords: 1 },
  );
  const invoke = (key, execute) =>
    tryInvokeTool({ ...tool, execute }, { key }, c);
  await invoke("a", () => {
    throw Error("unknown");
  });
  await invoke("b", () => {
    throw new ToolError({ message: "no", code: "NO", outcome: "not-executed" });
  });
  assert.equal((await invoke("b", () => 1)).ok, true);
  assert.equal((await invoke("c", () => 1)).ok, true);
  assert.equal((await c.inspect()).length, 2);
  await delay(15);
  assert.equal((await c.inspect()).length, 1);
  assert.equal((await invoke("a", () => 1)).error.code, "OUTCOME_UNKNOWN");
});

test("two SQLite connections share reservations and recover interrupted work", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "two-"));
  const path = join(dir, "db");
  const a = new DatabaseSync(path),
    b = new DatabaseSync(path);
  t.after(() => {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const settings = { operationId: "id" };
  const ready = Promise.withResolvers(),
    gate = Promise.withResolvers();
  const first = setup(operation, {
    ...settings,
    store: sqliteStore(a),
    onReserved: async (id) => {
      ready.resolve(id);
      await gate.promise;
    },
  });
  const second = setup(operation, { ...settings, store: sqliteStore(b) });
  const request = invokeTool(tool, {}, first);
  const id = await ready.promise;
  assert.equal((await second.inspect())[0].state, "pending");
  await assert.rejects(invokeTool(tool, {}, second), code("DUPLICATE"));
  gate.resolve();
  await request;
  await assert.rejects(second.resolve(id, "not-executed"), /unavailable/);
  // Restore the persisted state of a worker that exited before recording its result.
  sqliteStore(a).transaction((rows) => {
    rows.get(id).state = "running";
  });
  await assert.rejects(invokeTool(tool, {}, second), code("DUPLICATE"));
  await second.resolve(id, "unknown");
  await assert.rejects(invokeTool(tool, {}, second), code("OUTCOME_UNKNOWN"));
  await second.resolve(id, "succeeded");
  await assert.rejects(invokeTool(tool, {}, second), code("DUPLICATE"));
});
test("turn, run and chat scopes are independent, explicit tool override allows repeated draws", async () => {
  for (const [scope, expected] of [
    ["turn", 4],
    ["run", 2],
    [() => "chat", 1],
  ]) {
    const opts = setup({ scope, deduplicate: "arguments" });
    let n = 0;
    for (let i = 0; i < 2; i++) {
      let round = 0;
      const result = await run("send", {
        ...opts,
        model: "fake",
        toolErrors: "return",
        tools: [{ ...tool, execute: () => ++n }],
        provider: {
          capabilities: { tools: true, streaming: false },
          async generate() {
            return ++round < 3
              ? {
                  text: "",
                  calls: [{ name: "notify", args: {}, id: String(round) }],
                }
              : { text: "ok" };
          },
        },
      });
      assert.equal(result.status, "completed");
    }
    assert.equal(n, expected);
  }
  const c = setup(operation, { tools: { notify: { deduplicate: "none" } } });
  await invokeTool(tool, {}, c);
  await invokeTool(tool, {}, c);
  assert.deepEqual(await c.inspect(), []);
});
