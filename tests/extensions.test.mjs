import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqlite } from "@hargeness/storage-sqlite";
import { accounting, BudgetExceeded } from "@hargeness/accounting";
import { memory, memoryTools } from "@hargeness/memory";
import { run } from "@hargeness/core";

function file(t) {
  const dir = mkdtempSync(join(tmpdir(), "hargeness-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "test.sqlite");
}

test("SQLite is standalone, isolates namespaces and round-trips JSON without coercion", (t) => {
  const path = file(t);
  const db = sqlite(path);
  const value = { label: "日本語\0", data: [false, null, "", 12] };
  db.table("a").set("id", value);
  db.table("a").set("id\0", null);
  db.table("b").set("id", "other");
  for (const bad of [
    undefined,
    { missing: undefined },
    NaN,
    new Date(),
    1n,
    Infinity,
    [undefined],
  ]) {
    assert.throws(() => db.table("a").set("id", bad));
  }
  db.close();
  const again = sqlite(path);
  assert.deepEqual(again.table("a").get("id"), value);
  assert.equal(again.table("a").get("id\0"), null);
  assert.deepEqual(again.table("b").values(), ["other"]);
  assert.equal(again.table("b").delete("id"), true);
  assert.equal(again.table("b").delete("id"), false);
  assert.equal(again.table("b").get("id"), undefined);
  again.close();
});

test("empty, non-SQLite, legacy, future and altered schemas are rejected byte for byte", (t) => {
  for (const kind of [
    "empty",
    "bad",
    "legacy",
    "version",
    "schema",
    "application",
  ]) {
    const path = file(t);
    if (kind === "empty" || kind === "bad")
      writeFileSync(path, kind === "bad" ? "old format" : "");
    else {
      if (kind !== "legacy") sqlite(path).close();
      const db = new DatabaseSync(path);
      db.exec(
        {
          legacy: "CREATE TABLE old(value); INSERT INTO old VALUES(42)",
          version: "PRAGMA user_version=2",
          application: "PRAGMA application_id=0",
          schema: "ALTER TABLE documents ADD COLUMN other TEXT",
        }[kind],
      );
      db.close();
    }
    const before = readFileSync(path);
    assert.throws(() => sqlite(path), kind);
    assert.deepEqual(readFileSync(path), before, kind);
  }
});

function crashWriter(path, sql) {
  const child = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    `import { DatabaseSync } from "node:sqlite";
     const db = new DatabaseSync(process.argv[1]);
     db.exec(process.argv[2]);
     process.kill(process.pid, "SIGKILL");`,
    path,
    sql,
  ]);
  assert.equal(child.signal, "SIGKILL", child.stderr.toString());
}

function files(path) {
  return ["", "-wal", "-shm", "-journal"].map((suffix) =>
    existsSync(path + suffix) ? readFileSync(path + suffix) : null,
  );
}

test("reject foreign WAL before opening it and leave all files unchanged", (t) => {
  const path = file(t);
  crashWriter(
    path,
    `PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE other(id); INSERT INTO other VALUES(123)`,
  );
  const before = files(path);
  assert.ok(before[1]?.length && before[2]?.length);
  assert.throws(() => sqlite(path), /Unsupported/);
  assert.deepEqual(files(path), before);
});

test("reject WAL headers even with matching schema, and never adopt orphan sidecars", (t) => {
  const path = file(t);
  sqlite(path).close();
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL");
  db.close();
  const before = files(path);
  assert.equal(before[1], null);
  assert.throws(() => sqlite(path), /Unsupported/);
  assert.deepEqual(files(path), before);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const empty = file(t);
    writeFileSync(empty + suffix, "orphan");
    assert.throws(() => sqlite(empty), /Unsupported/);
    assert.equal(existsSync(empty), false);
    assert.equal(readFileSync(empty + suffix, "utf8"), "orphan");
  }
});

test("only the current format gets SQLite rollback recovery after a crash", (t) => {
  for (const current of [false, true]) {
    const path = file(t);
    if (current) {
      const db = sqlite(path);
      db.table("notes").set("key", "committed");
      db.close();
    } else {
      const db = new DatabaseSync(path);
      db.exec("CREATE TABLE other(id); INSERT INTO other VALUES(1)");
      db.close();
    }
    // A small cache forces dirty pages to disk before COMMIT.
    crashWriter(
      path,
      `PRAGMA cache_size=5; BEGIN;
      ${current ? "UPDATE documents SET value=json_quote(hex(zeroblob(100000)))" : "UPDATE other SET id=zeroblob(200000)"};`,
    );
    const before = files(path);
    assert.ok(before[3]?.length > 512);
    if (!current) {
      assert.throws(() => sqlite(path), /Unsupported/);
      assert.deepEqual(files(path), before);
    } else {
      const reopened = sqlite(path);
      assert.equal(reopened.table("notes").get("key"), "committed");
      reopened.close();
      assert.equal(existsSync(path + "-journal"), false);
    }
  }
});

const provider = (generate) => ({
  capabilities: { tools: true, streaming: true },
  generate,
});
test("accounting wraps per request, admits all scopes together and preserves the last snapshot", async () => {
  const ledger = accounting();
  let dispatched = 0;
  const base = provider(async (req) => {
    dispatched++;
    req.onUsage({ totalTokens: 1 });
    req.onUsage({ inputTokens: 3, outputTokens: 2, raw: { price: 7 } });
    return { text: "done" };
  });
  const execute = (task, period) =>
    run("test", {
      model: "demo",
      provider: ledger.wrap(base, (model) => ({
        limits: [
          { key: "user", calls: 3 },
          { key: task, calls: 1 },
          { key: period, cost: 14 },
          { key: model, tokens: 15 },
        ],
        price: (usage) => usage.raw.price,
      })),
    });
  const one = await execute("A", "jan");
  assert.deepEqual(one.usage, [
    { inputTokens: 3, outputTokens: 2, raw: { price: 7 } },
  ]);
  assert.ok((await execute("A", "jan")).error instanceof BudgetExceeded);
  assert.equal((await execute("B", "jan")).status, "completed");
  assert.equal((await execute("C", "jan")).error.key, "jan");
  assert.equal((await execute("C", "feb")).status, "completed");
  assert.equal((await execute("D", "feb")).error.key, "user");
  assert.equal(dispatched, 3);
  assert.equal(ledger.totals("user").cost, 21);
  assert.equal(ledger.totals("demo").tokens, 15);
  assert.equal(ledger.totals().calls, 3);
  assert.throws(
    () => ledger.begin("other", [{ key: "demo", tokens: 15 }]),
    BudgetExceeded,
  );
  assert.throws(() => ledger.begin("tool", [{ key: "tool", cost: -1 }]));
  assert.throws(() => ledger.begin("tool", [{ key: "a" }, { key: "a" }]));
});

test("pending calls, missing metrics and zero are distinct; reconciliation never dispatches", async () => {
  const ledger = accounting();
  const limits = [{ key: "tool:query", calls: 3, cost: 2, tokens: 4 }];
  const gate = Promise.withResolvers();
  const pending = run("first", {
    model: "mock",
    provider: ledger.wrap(
      provider(async () => gate.promise),
      { limits },
    ),
  });
  assert.equal(ledger.records()[0].status, "running");
  assert.throws(() => ledger.begin("tool", limits), BudgetExceeded);
  gate.resolve({ text: "ok" });
  await pending;
  const [e] = ledger.records();
  assert.equal(e.status, "completed");
  assert.equal(e.usageState, "missing");
  assert.equal(e.costState, "missing");
  assert.equal(ledger.totals().tokens, undefined);
  assert.equal(ledger.totals().cost, undefined);
  assert.throws(() => ledger.begin("tool", limits), BudgetExceeded);
  ledger.settle(e.id, { usage: { totalTokens: 0 } });
  assert.equal(ledger.totals().tokens, 0);
  assert.throws(() => ledger.begin("tool", limits), BudgetExceeded);
  ledger.settle(e.id, { cost: 0 });
  assert.throws(() => ledger.settle(e.id, { cost: 1 }));
  const second = ledger.begin("tool", limits);
  ledger.finish(second, "failed", { cost: 1 });
  assert.equal(ledger.totals().cost, 1);
  assert.throws(() => ledger.finish(second, "completed"));
  assert.throws(() => ledger.begin("tool", limits), BudgetExceeded);
  const third = ledger.begin("tool", [{ key: "tool:query", calls: 3 }]);
  assert.throws(
    () => ledger.begin("tool", [{ key: "tool:query", calls: 3 }]),
    BudgetExceeded,
  );
  ledger.finish(third, "completed", { usage: { inputTokens: 3 } });
  assert.equal(ledger.totals().unknownTokens, 2);
});

test("aborted and failed requests retain provisional usage, pricing failures keep execution state", async () => {
  for (const abort of [true, false]) {
    const ledger = accounting();
    const controller = new AbortController();
    const result = await run("test", {
      model: "m",
      signal: controller.signal,
      provider: ledger.wrap(
        provider(async (req) => {
          req.onUsage({ totalTokens: 8 });
          if (abort) controller.abort();
          throw new Error("network");
        }),
        { limits: [], price: () => 0 },
      ),
    });
    const [e] = ledger.records();
    assert.equal(e.status, abort ? "cancelled" : "failed");
    assert.equal(e.status, result.status);
    assert.equal(e.usageState, "provisional");
    assert.equal(e.usage.totalTokens, 8);
    assert.equal(e.costState, "missing");
    assert.equal(ledger.totals().tokens, undefined);
    ledger.settle(e.id, { usage: { totalTokens: 9 }, cost: 11 });
    assert.equal(ledger.totals().tokens, 9);
    assert.equal(ledger.records()[0].status, e.status);
  }
  const ledger = accounting();
  const result = await run("test", {
    model: "m",
    provider: ledger.wrap(
      provider(async (req) => {
        req.onUsage({ totalTokens: 0 });
        return { text: "ok" };
      }),
      { limits: [], price: () => NaN },
    ),
  });
  assert.equal(result.status, "failed");
  assert.equal(ledger.records()[0].status, "completed");
  assert.equal(ledger.totals().tokens, 0);
  assert.equal(ledger.totals().cost, undefined);
});

test("memory CRUD respects the host policy even with known IDs, mutation and injected arguments", async () => {
  const store = new Map();
  const a = memory(
    {
      scope: "a",
      allow: (op, entry, text) =>
        text !== "denied" && !(op === "search" && entry.text === "hidden"),
    },
    store,
  );
  const b = memory({ scope: "b" }, store);
  const entry = a.save("One");
  entry.text = "mutated";
  a.save("hidden");
  assert.deepEqual(
    a.search("ONE").map((e) => e.text),
    ["One"],
  );
  assert.equal(a.search().length, 1);
  assert.throws(() => a.save("denied"));
  assert.throws(() => a.update(entry.id, "denied"));
  assert.deepEqual(b.search(), []);
  assert.throws(() => b.update(entry.id, "two"));
  assert.throws(() => b.delete(entry.id));
  const tools = memoryTools(a, ["search", "update", "delete"]);
  assert.deepEqual(
    tools.map((t) => t.name),
    ["memory_search", "memory_update", "memory_delete"],
  );
  const invoke = (name, args) =>
    run("test", {
      model: "test",
      tools,
      provider: provider(async ({ messages }) =>
        messages.length === 1
          ? { text: "", calls: [{ name: "memory_" + name, id: "m", args }] }
          : { text: messages.at(-1).text },
      ),
    });
  assert.equal(
    (await invoke("search", { query: "", scope: "b" })).status,
    "failed",
  );
  assert.equal(
    (await invoke("update", { id: entry.id, text: "Two" })).status,
    "completed",
  );
  assert.equal(
    JSON.parse((await invoke("search", { query: "two" })).text)[0].id,
    entry.id,
  );
  assert.equal((await invoke("delete", { id: entry.id })).text, "true");
  assert.deepEqual(a.search(), []);
});

test("SQLite restores independent ledger and memory stores without retrying in-flight entries", (t) => {
  const path = file(t);
  const db = sqlite(path);
  const a = accounting(db.table("charges"));
  const id = a.begin("external", [{ key: "parent" }]);
  const m = memory({ scope: "demo" }, db.table("memories"));
  const note = m.save("remember this");
  db.close();
  const again = sqlite(path);
  const ledger = accounting(again.table("charges"));
  assert.equal(ledger.records()[0].status, "interrupted");
  assert.throws(
    () => ledger.begin("other", [{ key: "parent", cost: 5 }]),
    BudgetExceeded,
  );
  ledger.settle(id, { cost: 3 });
  assert.equal(ledger.totals("parent").cost, 3);
  assert.deepEqual(
    memory({ scope: "demo" }, again.table("memories")).search(),
    [note],
  );
  again.close();
});

test("SQLite refuses URI filenames that can redirect initialization to a different file", () => {
  assert.throws(() => sqlite("file:example"), /file path/);
});

test("partial tokens can be settled and late callbacks cannot invalidate final usage", async () => {
  const ledger = accounting();
  let callback;
  await run("test", {
    model: "m",
    provider: ledger.wrap(
      provider(async (req) => {
        callback = req.onUsage;
        req.onUsage({ inputTokens: 1 });
        assert.equal(ledger.records()[0].usageState, "provisional");
        return { text: "done" };
      }),
      { limits: [] },
    ),
  });
  const [entry] = ledger.records();
  assert.equal(entry.usageState, "provisional");
  assert.equal(ledger.totals().tokens, undefined);
  ledger.settle(entry.id, { usage: { totalTokens: 3 } });
  callback({ totalTokens: 23 });
  assert.equal(ledger.totals().tokens, 3);
});

test("unknown record versions are rejected before recovery", () => {
  const store = new Map();
  const id = accounting(store).begin("interrupted", []);
  store.set("other", { format: 2 });
  assert.throws(() => accounting(store), /Unsupported/);
  assert.equal(store.get(id).status, "running");
  assert.throws(
    () => memory({ scope: "a" }, new Map([["x", { format: 2 }]])),
    /Unsupported/,
  );
});

test("direct memory tools return typed values without JSON parsing", async () => {
  const { invokeTool } = await import("@hargeness/core");
  const { memory, memoryTools } = await import("@hargeness/memory");
  const [save, search, update, remove] = memoryTools(
    memory({ scope: "demo" }),
    ["save", "search", "update", "delete"],
  );
  const entry = await invokeTool(save, { text: "old" });
  const changed = await invokeTool(update, { id: entry.id, text: "new" });
  assert.deepEqual(await invokeTool(search, { query: "new" }), [changed]);
  assert.equal(await invokeTool(remove, { id: entry.id }), true);
});
