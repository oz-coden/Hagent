import test from "node:test";
import assert from "node:assert/strict";
import { limits, sessionQueue } from "@hagent/limits";
import { sessionWrites, toolBatches } from "@hagent/tool-control";

test("sessions admit once, filter cancellation, and never run cancelled waiters", async () => {
  const gate = limits({ rules: { lane: { concurrent: 1 } } });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const finished = [];
  const queue = sessionQueue({
    gate, timeoutMs: 5000, capacity: 2,
    request: () => ({ keys: ["lane"], wait: "queue" }),
    execute(job) {
      assert.equal(job.name, "running");
      started.resolve();
      return release.promise;
    },
    finish(job, outcome) { finished.push(outcome.status); throw Error("observer"); },
  });
  const a = queue.enqueue({ name: "running" });
  await started.promise;
  const b = queue.enqueue({ name: "waiting" });
  assert.equal(queue.enqueue({}), null);
  assert.deepEqual(queue.list(j => j.name === "waiting"), [{id: b.id, queued: true}]);
  assert.equal(queue.cancel(j => j.name === "unknown"), false);
  assert.ok(queue.cancel(j => j.id === b.id));
  assert.equal((await b.promise).status, "cancelled");
  release.resolve(42);
  assert.equal((await a.promise).result, 42);
  assert.deepEqual(finished, ["cancelled", "completed"]);
  assert.deepEqual(queue.list(() => true), []);
});

test("rejected session notifications neither leak nor hold a slot", async () => {
  const events = [];
  const queue = sessionQueue({
    gate: limits(), capacity: 1, timeoutMs: 5000,
    request: () => ({keys: []}),
    execute: () => 42,
    async event(job, phase) { events.push(phase); throw Error("event"); },
    async finish(job, outcome) { events.push(outcome.status); throw Error("finish"); },
  });
  assert.equal((await queue.enqueue({}).promise).result, 42);
  assert.equal((await queue.enqueue({}, {signal: AbortSignal.abort()}).promise).status, "cancelled");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["accepted", "started", "completed", "accepted", "cancelled"]);
});

test("sessions fail before execution if a persistence barrier returns a promise", async () => {
  for (const phase of ["accept", "start"]) {
    let executed = false, accepted;
    const queue = sessionQueue({
      gate: limits(), capacity: 1, timeoutMs: 5000,
      request: () => ({keys: []}),
      [phase]: async () => { throw Error("late storage failure"); },
      execute() { executed = true; },
      finish(job, outcome, saved) { accepted = saved; },
    });
    const outcome = await queue.enqueue({}).promise;
    assert.equal(outcome.status, "failed");
    assert.match(outcome.error.message, /synchronous/);
    assert.equal(accepted, phase === "start");
    assert.equal(executed, false);
    assert.deepEqual(queue.list(() => true), []);
  }
  await new Promise(resolve => setImmediate(resolve));
});

test("session requests and result classifiers cannot silently accept promises", async () => {
  for (const phase of ["request", "limited"]) {
    let executed = false;
    const queue = sessionQueue({
      gate: limits(), capacity: 1, timeoutMs: 5000,
      request: () => ({keys: []}),
      execute() { executed = true; return 42; },
      [phase]: async () => { throw Error("unexpected async hook"); },
    });
    const outcome = await queue.enqueue({}).promise;
    assert.equal(outcome.status, "failed");
    assert.match(outcome.error.message, /synchronous/);
    assert.equal(executed, phase === "limited");
  }
  await new Promise(resolve => setImmediate(resolve));
});

test("only a synchronous true grants session listing or cancellation", async () => {
  const queue = sessionQueue({
    gate: limits(), capacity: 1, timeoutMs: 5000,
    request: () => ({keys: []}),
    execute: () => 42,
  });
  const ticket = queue.enqueue({});
  for (const allow of [async () => false, async () => { throw Error("lookup failed"); }]) {
    assert.throws(() => queue.list(allow), /synchronous/);
    assert.throws(() => queue.cancel(allow), /synchronous/);
  }
  assert.deepEqual(queue.list(() => "false"), []);
  assert.equal(queue.cancel(() => ({})), false);
  assert.equal((await ticket.promise).status, "completed");
  await new Promise(resolve => setImmediate(resolve));
});

test("expired, pre-aborted, storage failure and timeout release capacity", async () => {
  let calls = 0;
  const queue = sessionQueue({
    gate: limits(), capacity: 1, timeoutMs: 10,
    request: () => ({keys: []}),
    start(job) { if (job.fail) throw Error("storage"); },
    async execute(job, signal) {
      calls++;
      if (job.slow) await new Promise(r => setTimeout(r, 30));
      signal.throwIfAborted();
      return 1;
    },
  });
  assert.equal((await queue.enqueue({}, {until: 0}).promise).status, "expired");
  assert.equal((await queue.enqueue({}, {signal: AbortSignal.abort()}).promise).status, "cancelled");
  assert.equal((await queue.enqueue({fail: true}).promise).status, "failed");
  assert.equal((await queue.enqueue({slow: true}).promise).status, "timed_out");
  assert.equal((await queue.enqueue({}).promise).status, "completed");
  assert.equal(calls, 2);
});

test("session writes deduplicate canonical arguments, serialize and close only one family", async () => {
  const writes = sessionWrites(new AbortController().signal);
  const events = [];
  function write(identity, family = "a") {
    return writes.run({
      family, lane: "writes", identity,
      execute() {
        events.push(identity);
        if (identity === "throw") throw Error("unknown");
        return identity;
      },
      classify: v => v === "retry" ? "retry" : "retain",
      unknown: () => "uncertain",
    });
  }
  assert.equal(writes.hasAttempted(), false);
  const v = {a: 1, b: 2};
  await Promise.all([write(v), write({b: 2, a: 1})]);
  await write("retry");
  await write("retry");
  assert.deepEqual(await Promise.all([write("throw"), write("later"), write("other", "b")]),
    ["uncertain", "uncertain", "other"]);
  assert.deepEqual(events, [v, "retry", "retry", "throw", "other"]);
  assert.ok(writes.hasAttempted());
  await assert.rejects(write({invalid: undefined}));
});

test("batch quotas and escaped replies span rounds in input order", async () => {
  const limits = {calls: 3, batch: 2, parallel: 2, outputChars: 150, perResultChars: 90, previewChars: 40};
  const batches = toolBatches(limits);
  const signal = new AbortController().signal;
  const handlers = {
    async execute(i) {
      if (i === 0) { await new Promise(r => setTimeout(r, 5)); return "\0".repeat(300); }
      if (i === 1) throw Error("failure");
      return i;
    },
    denied: () => "denied", failed: () => "failed",
  };
  const first = batches.run([0,1,2], signal, handlers);
  await assert.rejects(batches.run([], signal, handlers));
  const rows = [...await first, ...await batches.run([3,4], signal, handlers)];
  assert.deepEqual(rows.slice(1).map(x => x.value), ["failed", "denied", 3, "denied"]);
  assert.equal(JSON.parse(rows[0].content).truncated, true);
  assert.ok(rows.every(x => x.content.length <= 90));
  assert.ok(rows.reduce((s, x) => s + x.content.length, 0) <= 150);
  assert.equal(batches.available(), false);
  assert.throws(() => toolBatches({...limits, parallel: 0}));
});
