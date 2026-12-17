import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { limits, sqliteStore, memoryStore, LimitError } from "@hagent/limits";

const ok = () => 1;
const request = { keys: ["x"] };
const wait = { ...request, wait: "queue" };
const reason = (name) => (e) =>
  e instanceof LimitError && e.blocks.some((b) => b.reason === name);
const rate = { kind: "fixed", limit: 2, periodMs: 100 };
function limiter(x, settings = {}) {
  return limits({ pollMs: 2, rules: { x }, ...settings });
}
async function hold(l, req = request) {
  const entered = Promise.withResolvers(),
    gate = Promise.withResolvers();
  const result = l.run(req, () => {
    entered.resolve();
    return gate.promise;
  });
  await Promise.race([entered.promise, result]);
  return {
    release: async () => {
      gate.resolve();
      await result;
    },
    result,
  };
}
test("fixed, sliding and bucket use different recovery boundaries and variable cost", async () => {
  for (const [kind, at] of [
    ["fixed", 100],
    ["sliding", 180],
    ["bucket", 130],
  ]) {
    let now = 80;
    const l = limiter({ rate: { ...rate, kind } }, { clock: () => now });
    await l.run({ keys: [{ key: "x", cost: 2 }] }, ok);
    await assert.rejects(
      l.run(request, ok),
      (e) => e.blocks[0].retryAt === at && e.blocks[0].retryAfterMs === at - 80,
    );
    now = at - 1;
    await assert.rejects(l.run(request, ok), reason("rate"));
    now = at;
    assert.equal(await l.run(request, ok), 1);
  }
});
test("all required keys are checked before charging anything", async () => {
  const l = limits({
    rules: { host: { concurrent: 1 }, user: { rate }, model: { rate } },
  });
  const a = await hold(l, { keys: ["host"] });
  await assert.rejects(
    l.run({ keys: ["user", "model", "host"] }, ok),
    reason("concurrency"),
  );
  assert.deepEqual(
    (await l.inspect()).limits.map((x) => x.used),
    [0, 0, 0],
  );
  await a.release();
  await assert.rejects(l.run({ keys: ["user", "user"] }, ok), /Duplicate/);
  await assert.rejects(l.run({ keys: ["missing"] }, ok), /Unknown/);
  assert.equal(await limits().run({ keys: [] }, ok), 1);
});
test("provisional costs survive reset and window changes, unknown is conservative", async () => {
  let now = 0;
  const l = limiter(
    { rate: { ...rate, charge: "completed", limit: 1 } },
    { clock: () => now, classify: () => "unknown" },
  );
  const first = await hold(l);
  now = 110;
  await l.reset("x");
  await assert.rejects(l.run(request, ok), reason("rate"));
  await first.release();
  await assert.rejects(l.run(request, ok), reason("rate"));
  await l.reset("x");
  await assert.rejects(
    l.run(request, () => {
      throw Error("unconfirmed");
    }),
    /unconfirmed/,
  );
  assert.equal((await l.inspect()).limits[0].used, 1);
});
test("accepted charge, cancellation refund, queue limits, pause and observers", async () => {
  const l = limiter(
    {
      concurrent: 1,
      rate: {
        ...rate,
        periodMs: 60000,
        charge: "accepted",
        refund: { cancelled: true },
      },
    },
    { maxPerGroup: 1, maxQueue: 2 },
  );
  const events = [];
  const off = l.subscribe((e) => events.push(e.kind));
  l.subscribe(() => {
    throw Error("ignored");
  });
  const first = await hold(l);
  const b = l.submit(wait, ok);
  const canceled = assert.rejects(b.result, reason("cancelled"));
  assert.equal((await l.inspect()).limits[0].used, 2);
  await assert.rejects(l.run(wait, ok), reason("queue"));
  assert.equal(await b.cancel(), true);
  await canceled;
  assert.equal((await l.inspect()).limits[0].used, 1);
  await l.pause();
  await first.release();
  await assert.rejects(l.run(request, ok), reason("paused"));
  await l.resume();
  await l.run(request, ok);
  off();
  assert.ok(
    events.includes("queued") &&
      events.includes("finished") &&
      events.includes("cancelled"),
  );
});
test("reserved lane and borrowing respect a waiting foreground job", async () => {
  for (const lend of [true, false]) {
    const l = limiter({ concurrent: 2, reserved: { fg: 1 }, lend });
    const a = await hold(l);
    if (!lend) {
      await assert.rejects(l.run(request, ok), reason("reserved"));
      await l.run({ ...request, lane: "fg" }, ok);
    } else {
      const b = await hold(l);
      const seq = [];
      const bg = l.run(wait, () => seq.push("bg"));
      const fg = l.run({ ...wait, lane: "fg" }, () => seq.push("fg"));
      await b.release();
      await Promise.all([bg, fg]);
      assert.deepEqual(seq, ["fg", "bg"]);
    }
    await a.release();
  }
});
test("FIFO, priority, group fairness and custom selection", async () => {
  for (const [order, expected] of [
    ["fifo", "abc"],
    ["priority", "bac"],
    ["fair", "acb"],
    [(jobs) => jobs.at(-1).id, "cba"],
  ]) {
    const l = limiter({ concurrent: 1 }, { order });
    const first = await hold(l, { ...request, group: "start" });
    const seq = [];
    const jobs = ["a", "b", "c"].map((name) =>
      l.run(
        {
          ...wait,
          group: name === "c" ? "other" : "common",
          priority: name === "b" ? 2 : 1,
        },
        () => seq.push(name),
      ),
    );
    assert.equal((await l.inspect()).waiting.length, 3);
    await first.release();
    await Promise.all(jobs);
    assert.equal(seq.join(""), expected);
  }
});
test("aging, dynamic limits and queued signal cancellation", async () => {
  let now = 0;
  const l = limiter(
    { concurrent: 0 },
    { order: "priority", agingMs: 10, clock: () => now },
  );
  const seq = [],
    signal = new AbortController();
  const a = l.run(wait, () => seq.push("a"));
  now = 40;
  const b = l.run({ ...wait, priority: 2 }, () => seq.push("b"));
  const c = l.run({ ...wait, signal: signal.signal }, () => seq.push("c"));
  signal.abort();
  await assert.rejects(c, { name: "AbortError" });
  await l.update("x", { concurrent: 1 });
  await Promise.all([a, b]);
  assert.deepEqual(seq, ["a", "b"]);
  assert.equal((await l.inspect()).stats.maxWaitMs, 40);
});
test("custom rate and wait policy, timeout leaves no ticket", async () => {
  const l = limiter({
    rate: {
      ...rate,
      kind: "custom",
      charge: () => "started",
      check: ({ job }) => ({ allowed: job.group === "paid" }),
    },
  });
  await assert.rejects(
    l.run(
      {
        ...request,
        wait: (blocks) => (blocks[0].reason === "rate" ? 5 : "reject"),
      },
      ok,
    ),
    reason("timeout"),
  );
  assert.deepEqual((await l.inspect()).waiting, []);
  await l.run({ ...request, group: "paid" }, ok);
  assert.equal((await l.inspect()).stats.timedOut, 1);
});
test("shared SQLite across connections and reopen retains rate, refunds and overrides", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "limits-")),
    path = join(dir, "test.sqlite");
  let a = new DatabaseSync(path);
  const b = new DatabaseSync(path);
  t.after(() => {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const make = (db) =>
    limiter(
      {
        concurrent: 1,
        rate: {
          ...rate,
          periodMs: 60000,
          kind: "sliding",
          refund: { failure: true },
        },
      },
      { store: sqliteStore(db) },
    );
  const one = make(a),
    two = make(b);
  const first = await hold(one);
  await assert.rejects(two.run(request, ok), reason("concurrency"));
  await first.release();
  await assert.rejects(
    two.run(request, () => {
      throw Error("failed");
    }),
    /failed/,
  );
  await two.update("x", { limit: 1 });
  a.close();
  a = new DatabaseSync(path);
  await assert.rejects(make(a).run(request, ok), reason("rate"));
  await two.reset("x");
  await make(a).run(request, ok);
});
test("stale leases default to hold or optionally release, stale worker cannot clear a new owner", async () => {
  for (const expired of ["hold", "release"]) {
    let now = 1;
    const store = memoryStore();
    const make = () =>
      limiter(
        { concurrent: 1 },
        { clock: () => now, store, leaseMs: 10000, expired },
      );
    const one = make(),
      two = make();
    const a = await hold(one);
    now += 10001;
    if (expired === "hold") {
      const [held] = (await two.inspect()).running;
      assert.equal(held.held, true);
      await assert.rejects(two.run(request, ok), reason("concurrency"));
      await two.resolve(held.id, "unknown");
    }
    const b = await hold(two);
    await a.release();
    await assert.rejects(one.run(request, ok), reason("concurrency"));
    await b.release();
  }
});
test("outer run, provider and tool count separately", async () => {
  const { sample } = await import("../examples/limits.mjs");
  const { result, report } = await sample();
  assert.equal(result.status, "completed");
  assert.equal(report.limits.find((x) => x.key === "chat").used, 1);
  assert.equal(result.turns, 4);
  assert.equal(report.limits.find((x) => x.key === "lookup").used, 3);
  assert.equal(report.stats.starts, 8);
});
test("dynamic rules isolate groups without blocking disjoint requests", async () => {
  const l = limits({
    rules: (key) => (key.startsWith("user/") ? { concurrent: 1 } : undefined),
    pollMs: 50,
  });
  const a = await hold(l, { keys: ["user/a"] });
  const b = l.run({ keys: ["user/a"], wait: "queue" }, ok);
  await a.release();
  await l.run({ keys: ["user/b"] }, ok);
  await b;
  assert.equal((await l.inspect()).limits.length, 2);
});

test("a terminated Node process leaves a detectable lease and no replayable work", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "limits-crash-")),
    path = join(dir, "worker.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 import {DatabaseSync} from "node:sqlite";
 import {limits,sqliteStore} from "@hagent/limits";
 const db=new DatabaseSync(process.argv[1]);
 const manager=limits({store:sqliteStore(db),clock:()=>1,rules:{host:{concurrent:1}}});
 await manager.run({keys:["host"]},()=>process.exit(27));
 `,
      path,
    ],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 27, child.stderr);
  const db = new DatabaseSync(path);
  try {
    const manager = limits({
      store: sqliteStore(db),
      clock: () => 40000,
      rules: { host: { concurrent: 1 } },
    });
    const state = await manager.inspect();
    assert.equal(state.running[0].held, true);
    await assert.rejects(
      manager.run({ keys: ["host"] }, ok),
      reason("concurrency"),
    );
    await manager.resolve(state.running[0].id, "unknown");
    assert.equal(await manager.run({ keys: ["host"] }, ok), 1);
  } finally {
    db.close();
  }
});
test("concurrent bursts cannot overbook a completed-only multi-key budget", async () => {
  const l = limits({
    rules: {
      all: {
        rate: { ...rate, periodMs: 60000, limit: 7, charge: "completed" },
      },
      lane: { concurrent: 4 },
    },
    clock: () => 1,
    pollMs: 2,
  });
  let active = 0,
    peak = 0;
  const settled = await Promise.allSettled(
    Array.from({ length: 32 }, () =>
      l.run({ keys: ["all", "lane"] }, async () => {
        peak = Math.max(peak, ++active);
        await sleep(2);
        active--;
      }),
    ),
  );
  assert.equal(peak, 4);
  assert.equal(settled.filter((x) => x.status === "fulfilled").length, 4);
  const report = await l.inspect();
  assert.equal(report.limits[0].used, 4);
  assert.equal(report.stats.rejected, 28);
});
