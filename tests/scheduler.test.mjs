import test from "node:test";
import assert from "node:assert/strict";
import { scheduler } from "@hargeness/scheduler";
import { sqlite } from "@hargeness/storage-sqlite";
import { scheduleTools } from "@hargeness/turns";
import { invokeTool } from "@hargeness/core";
for (const [overlap, expected] of Object.entries({
  skip: [10],
  queue: [10, 20, 30],
  parallel: [10, 20, 30],
  coalesce: [10, 30],
})) {
  test("overlap " + overlap, async () => {
    let now = 0;
    const s = scheduler({ now: () => now }),
      seen = [],
      gate = Promise.withResolvers();
    s.register("slow", async (e) => {
      seen.push(e.scheduledAt);
      await gate.promise;
    });
    const id = s.schedule({ type: "slow", every: 10, count: 3, overlap });
    now = 10;
    s.tick();
    now = 35;
    s.tick();
    await Promise.resolve();
    assert.equal(seen.length, overlap === "parallel" ? 3 : 1);
    gate.resolve();
    await s.idle();
    assert.deepEqual(seen, expected);
    assert.equal(s.get(id).state, "done");
    assert.equal(s.history(id).length, 3);
  });
}
for (const [missed, expected] of Object.entries({
  skip: [],
  all: [10, 20, 30],
  latest: [30],
})) {
  test("restart " + missed, async (t) => {
    const db = sqlite(":memory:");
    t.after(() => db.close());
    const store = db.table("jobs"),
      seen = [];
    const first = scheduler({ store, now: () => 0 });
    const id = first.schedule({
      type: "run",
      every: 10,
      count: 3,
      ...(missed === "latest" ? {} : { missed }),
    });
    const restored = scheduler({ store, now: () => 35 });
    restored.register("run", (e) => seen.push(e.scheduledAt));
    restored.start();
    await restored.idle();
    assert.deepEqual(seen, expected);
    assert.equal(restored.get(id).state, "done");
  });
}
test("timezone, start/end, grace and invalid schedules", () => {
  const s = scheduler({ now: () => 0 });
  const startAt = Date.parse("2026-12-16T07:00:00+09:00");
  assert.equal(
    s.get(
      s.schedule({
        type: "test",
        cron: "0 7 * * *",
        timezone: "Asia/Tokyo",
        startAt,
        endAt: startAt,
      }),
    ).next,
    startAt,
  );
  for (const spec of [
    { every: 0 },
    { cron: "bad" },
    { after: -1 },
    { every: 1, at: 1 },
    { at: 2, endAt: 1 },
  ])
    assert.throws(() => s.schedule({ type: "test", ...spec }));
  const s2 = scheduler({ now: () => 100 });
  const id = s2.schedule({ type: "test", at: 10, gracePeriod: 20 });
  s2.tick();
  assert.equal(s2.history(id)[0].status, "skipped");
});
test("crash after claim does not replay, including one-shot", async () => {
  const store = new Map(),
    s = scheduler({ store, now: () => 1 });
  s.register("run", () => 1);
  const id = s.schedule({ type: "run", at: 1 });
  s.tick();
  const copy = structuredClone(store),
    next = scheduler({ store: copy, now: () => 2 });
  next.register("run", () => assert.fail());
  next.start();
  await next.idle();
  assert.deepEqual(
    next.history(id).map((e) => e.status),
    ["interrupted"],
  );
});
test("events, errors, no automatic retry, manual execution and retention", async () => {
  const seen = [],
    errors = [];
  let n = 0;
  const s = scheduler({
    now: () => 0,
    saveOutput: true,
    historyLimit: 1,
    onError: (e) => errors.push(e.message),
    onEvent(e) {
      seen.push(e.status);
      throw Error("listener");
    },
  });
  s.register("run", () => {
    if (n++ === 0) throw Error("reason");
    return 42;
  });
  const id = s.schedule({ type: "run", after: 0 });
  s.tick();
  await s.idle();
  assert.equal(n, 1);
  assert.equal(s.history(id)[0].error, "reason");
  s.runNow(id);
  await s.idle();
  assert.equal(s.history(id).length, 1);
  assert.equal(s.history(id)[0].output, 42);
  assert.deepEqual(seen, ["started", "failed", "started", "completed"]);
  assert.ok(errors.length);
});
test("host policy applies to direct and tool operations", async () => {
  const s = scheduler({ now: () => 0 }),
    id = s.schedule({ type: "run", after: 100 });
  const [list, cancel] = scheduleTools(s, ["list", "cancel"], () => false);
  assert.deepEqual(await invokeTool(list, {}), []);
  await assert.rejects(invokeTool(cancel, { id }), /Denied/);
  await assert.rejects(invokeTool(cancel, {}), /Invalid/);
  assert.ok(s.pause(id));
  s.update(id, { type: "run", after: 10 });
  assert.ok(s.resume(id));
  assert.ok(s.cancel(id));
  s.delete(id);
  assert.deepEqual(s.list(), []);
});
test("fixed interval latest jumps over a long outage without accumulating a backlog", async () => {
  const store = new Map(),
    s = scheduler({ store, now: () => 0 });
  const id = s.schedule({ type: "run", every: 1 });
  const now = 1_000_000_000;
  const next = scheduler({ store, now: () => now });
  const seen = [];
  next.register("run", (e) => seen.push(e.scheduledAt));
  next.tick(true);
  await next.idle();
  assert.deepEqual(seen, [now]);
  assert.equal(next.get(id).next, now + 1);
});

test("manual-only tool grant cannot resume a paused job, including after restart", async (t) => {
  const db = sqlite(":memory:");
  t.after(() => db.close());
  const store = db.table("jobs"),
    seen = [];
  let now = 0;
  const s = scheduler({ store, now: () => now });
  s.register("send", (e) => seen.push(e.scheduledAt));
  const id = s.schedule({ type: "send", every: 10, count: 2 });
  s.pause(id);
  const [manual] = scheduleTools(s, ["run"], (op) => op === "run");
  await invokeTool(manual, { id });
  await s.idle();
  await s.stop();
  assert.equal(store.get(id).state, "paused");
  const restored = scheduler({ store, now: () => now });
  restored.register("send", (e) => seen.push(e.scheduledAt));
  now = 10;
  restored.tick(true);
  await restored.idle();
  assert.deepEqual(seen, [0]);
  assert.equal(restored.get(id).occurrences, 0);
  assert.equal(restored.resume(id), true);
  await restored.idle();
  assert.deepEqual(seen, [0, 10]);
  await restored.stop();
});

test("manual execution preserves a paused queue and does not overlap an active handler", async () => {
  let now = 0;
  const seen = [],
    s = scheduler({ now: () => now });
  const id = s.schedule({ type: "work", every: 10, overlap: "queue" });
  s.register("work", (e) => seen.push(e.scheduledAt));
  now = 20;
  s.tick();
  s.pause(id);
  assert.throws(() => s.runNow(id), /Busy/);
  await s.idle();
  now = 25;
  s.runNow(id);
  await s.idle();
  assert.deepEqual(seen, [10, 25]);
  assert.deepEqual(s.get(id).pending, [20]);
  assert.equal(s.get(id).state, "paused");
  s.resume(id);
  await s.idle();
  assert.deepEqual(seen, [10, 25, 20]);
  await s.stop();
});

test("grace period includes queue latency and accepts its exact boundary", async () => {
  for (const latency of [5, 6]) {
    let now = 10;
    const s = scheduler({ now: () => now }),
      seen = [],
      gate = Promise.withResolvers();
    s.register("slow", async (e) => {
      seen.push(e.scheduledAt);
      await gate.promise;
    });
    const id = s.schedule({
      type: "slow",
      startAt: 10,
      every: 10,
      count: 2,
      overlap: "queue",
      gracePeriod: 5,
    });
    s.tick();
    await Promise.resolve();
    now = 20;
    s.tick();
    now += latency;
    gate.resolve();
    await s.idle();
    assert.deepEqual(seen, latency === 5 ? [10, 20] : [10]);
    assert.equal(
      s.history(id).at(-1).status,
      latency === 5 ? "completed" : "skipped",
    );
    await s.stop();
  }
});

test("resume after stop cannot reactivate a persisted paused job", async () => {
  const store = new Map(),
    clock = scheduler({ store });
  const id = clock.schedule({ type: "check", after: 1000 });
  clock.pause(id);
  await clock.stop();
  assert.throws(() => clock.resume(id), /Stopped/);
  assert.equal(scheduler({ store }).get(id).state, "paused");
});

test("direct schedule operations keep native return values", async (t) => {
  const s = scheduler({ now: () => 0 });
  t.after(() => s.stop());
  const [create, list, get, cancel, history] = scheduleTools(
    s,
    ["create", "list", "get", "cancel", "history"],
    () => true,
  );
  const id = await invokeTool(create, {
    schedule: { type: "note", after: 100 },
  });
  assert.deepEqual(await invokeTool(list, {}), [await invokeTool(get, { id })]);
  assert.equal(await invokeTool(cancel, { id }), true);
  assert.equal((await invokeTool(history, { id }))[0].status, "cancelled");
});
