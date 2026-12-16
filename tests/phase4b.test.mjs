import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFallback, FallbackError, retryAfter } from "@hargeness/fallback";
import { createCache, toolKey } from "@hargeness/cache";
import { createBudget } from "@hargeness/accounting";
import { sqlite } from "@hargeness/storage-sqlite";
import { run } from "@hargeness/core";

test("priority, round-robin and custom orders skip disabled services", async () => {
  const candidates = ["A", "B", "C"].map((id) => ({ id, run: () => id }));
  const rr = createFallback(candidates, { strategy: "round-robin" });
  assert.deepEqual(
    await Promise.all([rr.run(), rr.run(), rr.run(), rr.run()]),
    ["A", "B", "C", "A"],
  );
  rr.disable("B");
  assert.equal(await rr.run(), "C");
  rr.enable("B");
  const custom = createFallback(candidates, {
    strategy: (ids) => ids.reverse(),
  });
  assert.equal(await custom.run(), "C");
  custom.disable("C");
  assert.equal(await custom.run(), "B");
  for (const strategy of [() => ["A", "A"], () => ["unknown"]]) {
    await assert.rejects(
      createFallback(candidates, { strategy }).run(),
      /Invalid candidate/,
    );
  }
  assert.throws(
    () => createFallback([...candidates, candidates[0]]),
    /duplicate/,
  );
});
test("service cooldown and Retry-After with earliest retry information", async () => {
  let now = 1000;
  assert.equal(retryAfter("2", now), 3000);
  assert.equal(retryAfter(new Date(4000).toUTCString(), now), 4000);
  for (const v of [null, "-1", "1.2", "bad"])
    assert.equal(retryAfter(v, now), undefined);
  const attempts = [];
  const f = createFallback(
    ["A", "B"].map((id) => ({
      id,
      run: () => {
        attempts.push(id);
        throw Error("busy");
      },
    })),
    {
      now: () => now,
      decide: (_, id) => ({
        next: true,
        reason: "busy",
        unavailableUntil: retryAfter(id === "A" ? "2" : "3", now),
      }),
    },
  );
  for (let n = 0; n < 2; n++)
    await assert.rejects(
      f.run(),
      (e) =>
        e instanceof FallbackError &&
        e.retryAt === 3000 &&
        e.attempts.length === 2,
    );
  assert.deepEqual(attempts, ["A", "B"]);
  now = 3000;
  await assert.rejects(f.run());
  assert.deepEqual(attempts, ["A", "B", "A"]);
  f.enable("B");
  await assert.rejects(f.run());
  assert.deepEqual(attempts, ["A", "B", "A", "B"]);
});
test("no implicit replay on unknown failure or cancellation", async () => {
  const ac = new AbortController();
  const candidates = [
    {
      id: "a",
      run: (cancel) => {
        if (cancel) ac.abort();
        throw Error("unknown");
      },
    },
    { id: "b", run: assert.fail },
  ];
  await assert.rejects(createFallback(candidates).run(false), /unknown/);
  await assert.rejects(
    createFallback(candidates, {
      decide: () => ({ next: true, reason: "busy" }),
    }).run(true, ac.signal),
    { name: "AbortError" },
  );
  await assert.rejects(
    createFallback(candidates, {
      decide: () => ({ next: false, reason: "stop" }),
    }).run(false),
    (e) => e.cause.message === "unknown",
  );
});
const request = { scope: "guild/1", key: "query" };
test("scoped cache, modes, expiry, capacity and detached results", async () => {
  let now = 0,
    n = 0;
  const c = createCache({ ttlMs: 10, maxEntries: 2, now: () => now });
  const load = (q = {}) => c.load({ ...request, ...q }, () => ({ n: ++n }));
  (await load()).n = 33;
  assert.equal((await load()).n, 1);
  assert.equal((await load({ mode: "no-store" })).n, 2);
  assert.equal((await load()).n, 1);
  assert.equal((await load({ mode: "refresh" })).n, 3);
  await assert.rejects(
    c.load({ ...request, mode: "refresh" }, () => {
      throw Error("offline");
    }),
  );
  assert.equal((await load()).n, 3);
  assert.equal((await load({ scope: "other" })).n, 4);
  await load({ key: "extra" });
  assert.equal((await load()).n, 6);
  now = 10;
  assert.equal((await load()).n, 7);
  const small = createCache({ ttlMs: 1, maxBytes: 1 });
  await small.load(request, () => 1);
  assert.equal(await small.load(request, () => 2), 2);
});
test("concurrent loads coalesce and stale writers cannot undo refresh or invalidation", async () => {
  const c = createCache({ ttlMs: 1000 });
  const a = Promise.withResolvers();
  const first = c.load(request, () => a.promise),
    joined = c.load(request, assert.fail);
  await c.load({ ...request, mode: "refresh" }, () => 2);
  a.resolve(1);
  assert.deepEqual(await Promise.all([first, joined]), [1, 1]);
  assert.equal(await c.load(request, assert.fail), 2);
  const pending = c.load({ ...request, mode: "refresh" }, () => 4);
  c.invalidate(request);
  await pending;
  assert.equal(await c.load(request, () => 5), 5);
});
test("explicit Tool opt-in, authorization on hits and no failure caching", async () => {
  const c = createCache({ ttlMs: 5000 });
  const tool = { name: "query" };
  let n = 0;
  const q = { ...request, authorize: () => true };
  const lookup = () => c.loadTool(tool, q, () => ++n);
  await lookup();
  await lookup();
  assert.equal(n, 2);
  tool.cacheable = true;
  await c.loadTool(tool, q, () => ({ ok: false, error: "failed" }));
  await lookup();
  await lookup();
  assert.equal(n, 3);
  await assert.rejects(
    c.loadTool(tool, { ...q, authorize: () => false }, assert.fail),
    /denied/,
  );
  await assert.rejects(c.loadTool(tool, request, assert.fail), /authorization/);
  c.invalidate({ ...q, key: toolKey(tool.name, q.key) });
  await lookup();
  assert.equal(n, 4);
});
test("SQLite snapshots survive reopen and expire", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cache-"));
  const path = join(dir, "cache.db");
  let db = sqlite(path),
    time = 0;
  t.after(() => {
    db.close();
    rmSync(dir, { force: true, recursive: true });
  });
  const open = () =>
    createCache({ store: db.table("cache"), ttlMs: 50, now: () => time });
  await open().load(request, () => 42);
  db.close();
  db = sqlite(path);
  assert.equal(await open().load(request, assert.fail), 42);
  time = 50;
  open().prune();
  assert.equal(db.table("cache").values().length, 0);
});
test("one model Tool, caller-specific budgets, fallback and hits without double charging", async () => {
  const budget = createBudget(
    ["A1", "A2", "B"].map((key) => ({
      key,
      unit: "credits",
      limit: 1,
      mode: "reserve",
    })),
  );
  const calls = [];
  const fallback = createFallback(
    ["A", "B"].map((id) => ({
      id,
      run: (user) => {
        const key = id === "A" ? id + user : id;
        const hold = budget.reserve({ [key]: 1 });
        if (!hold.ok) throw Error("quota");
        calls.push(key);
        budget.settle(hold.id, { [key]: 1 });
        return { source: id };
      },
    })),
    { decide: (e) => ({ next: e.message === "quota", reason: "quota" }) },
  );
  const cache = createCache({ ttlMs: 5000 });
  async function ask(user, mode = "default") {
    const tool = {
      name: "web_search",
      description: "search",
      cacheable: true,
      parameters: { type: "object" },
      execute: () =>
        cache.loadTool(
          tool,
          { scope: user, key: "q", mode, authorize: () => true },
          () => fallback.run(user),
        ),
    };
    const r = await run("search", {
      model: "test",
      tools: [tool],
      maxTurns: 2,
      provider: {
        capabilities: { tools: true, streaming: false },
        generate: async ({ messages, tools }) => {
          assert.equal(tools.length, 1);
          return messages.length === 1
            ? { text: "", calls: [{ id: "1", name: "web_search", args: {} }] }
            : { text: messages.at(-1).text };
        },
      },
    });
    return JSON.parse(r.text).source;
  }
  assert.equal(await ask("1"), "A");
  assert.equal(await ask("1"), "A");
  assert.equal(await ask("1", "refresh"), "B");
  assert.equal(await ask("2"), "A");
  assert.deepEqual(calls, ["A1", "B", "A2"]);
  assert.deepEqual(budget.pending(), []);
});
