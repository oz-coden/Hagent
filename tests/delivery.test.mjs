import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { delivery, sqliteStore, memoryStore } from "@hagent/delivery";
import { notifications } from "../examples/delivery.mjs";
const destination = { target: "a", adapter: "test" };
const message = {
  id: "msg",
  at: 0,
  owner: "u",
  contentId: "ref",
  destinations: [destination],
};
const op = (changeId) => ({ changeId, actor: "staff", reason: "verified" });
const make = (send, options = {}) =>
  delivery({
    authorize: () => true,
    manage: () => true,
    adapters: { test: { send } },
    ...options,
  });
const get = (q) => q.inspect("msg").recipients[0];
const pending = (q, policy) =>
  q.enqueue({ ...message, destinations: [{ ...destination, policy }] });
const ok = () => ({ status: "delivered" });
test("one claim across competing calls and distinct recipient outcomes", async () => {
  const calls = [];
  const q = make((c) => {
    calls.push(c.target);
    return c.target === "a" ? ok() : { status: "failed" };
  });
  const e = {
    ...message,
    destinations: [destination, { ...destination, target: "b" }],
  };
  assert.equal(q.enqueue(e), true);
  assert.equal(q.enqueue(e), false);
  assert.throws(() => q.enqueue(message), /conflict/);
  await Promise.all([q.dispatch(), q.dispatch()]);
  assert.deepEqual(calls, ["a", "b"]);
  assert.equal(q.inspect("msg").success, false);
  const [failed] = q.unresolved();
  assert.equal(failed.quarantined, true);
  q.retry("msg", "b", failed.revision, op("retry"));
  assert.throws(
    () => q.retry("msg", "b", failed.revision, op("retry")),
    /Duplicate/,
  );
  await q.dispatch();
  assert.deepEqual(calls, ["a", "b", "b"]);
});
test("latest access applies to deferred, automatic and manual attempts", async () => {
  let allowed = true,
    calls = 0,
    checks = 0;
  const q = make(
    () => {
      calls++;
      return { status: "failed" };
    },
    {
      authorize: () => {
        checks++;
        return allowed;
      },
    },
  );
  pending(q, { maxRetries: 1 });
  await q.dispatch();
  allowed = false;
  await q.dispatch();
  assert.equal(get(q).status, "blocked");
  q.retry("msg", "a", get(q).revision, op("manual"));
  await q.dispatch();
  assert.equal(calls, 1);
  assert.equal(checks, 3);
  const after = make(() => assert.fail(), {
    around: async (ctx, signal, start) => {
      allowed = false;
      await start(signal);
    },
    authorize: () => allowed,
  });
  allowed = true;
  after.enqueue(message);
  await after.dispatch();
  assert.equal(get(after).status, "blocked");
});
test("cancellation or pause during async authorization prevents sending", async () => {
  for (const action of ["pause", "cancel"]) {
    const gate = Promise.withResolvers();
    let calls = 0;
    const q = make(
      () => {
        calls++;
        return ok();
      },
      { authorize: () => gate.promise },
    );
    q.enqueue(message);
    const running = q.dispatch();
    if (action === "pause") q.pause();
    else q.cancel("msg", "a", 0, op("cancel"));
    gate.resolve(true);
    await running;
    assert.equal(calls, 0);
    q.resume();
    await q.dispatch();
    assert.equal(calls, action === "pause" ? 1 : 0);
  }
});
test("backoff, jitter, retry-after, attempts and expiry", async () => {
  let time = 0,
    calls = 0;
  const q = make(
    () => {
      calls++;
      return { status: "failed", retryAfterMs: 14 };
    },
    { clock: () => time, random: () => 0.5 },
  );
  pending(q, { maxRetries: 2, delayMs: 10, factor: 2, jitterMs: 4 });
  await q.dispatch();
  assert.equal(get(q).next, 14);
  time = 13;
  await q.dispatch();
  assert.equal(calls, 1);
  time = 14;
  await q.dispatch();
  assert.equal(get(q).next, 36);
  time = 36;
  await q.dispatch();
  await q.dispatch();
  assert.equal(get(q).quarantined, true);
  assert.equal(calls, 3);
  const expired = make(() => assert.fail(), { clock: () => time });
  expired.enqueue({ ...message, expiresAt: 36 });
  await expired.dispatch();
  assert.equal(get(expired).status, "expired");
});
test("unknown sends remain quarantined and management is denied by default", async () => {
  for (const mode of ["manual", "at-most-once", "at-least-once", "custom"]) {
    let calls = 0;
    const q = make(
      () => {
        calls++;
        throw Error("private-body");
      },
      { retry: () => true, manage: undefined },
    );
    pending(q, { mode, maxRetries: 1 });
    await q.dispatch();
    await q.dispatch();
    assert.equal(calls, ["custom", "at-least-once"].includes(mode) ? 2 : 1);
    assert.throws(
      () => q.retry("msg", "a", get(q).revision, op("retry"), true),
      /denied/,
    );
    assert.doesNotMatch(JSON.stringify(q.list()), /private-body/);
  }
});
test("stable idempotency key and acceptance distinct from delivery", async () => {
  const keys = [];
  const q = delivery({
    authorize: () => true,
    manage: () => true,
    adapters: {
      test: {
        idempotent: true,
        send: (c) => {
          keys.push(c.idempotencyKey);
          return keys.length === 1
            ? { status: "unknown" }
            : { status: "accepted", receipt: "receipt" };
        },
      },
    },
  });
  const policy = { mode: "idempotent", maxRetries: 1, completeOn: "delivered" };
  assert.throws(() => pending(make(ok), policy), /idempotency/);
  pending(q, policy);
  await q.dispatch();
  await q.dispatch();
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(q.inspect("msg").success, false);
  assert.equal(get(q).receipt, "receipt");
  q.resolve("msg", "a", get(q).revision, "delivered", op("confirmed"));
  assert.equal(q.inspect("msg").success, true);
  assert.throws(
    () => q.retry("msg", "a", get(q).revision, op("forbidden")),
    /Unsafe/,
  );
});
test("aggregate policies and audit retention", async () => {
  for (const success of ["any", "custom", { required: ["a"] }]) {
    const audit = [];
    const q = make((c) => (c.target === "a" ? ok() : { status: "failed" }), {
      success: (i) => i.recipients[0].status === "delivered",
      audit: (e) => audit.push(e),
    });
    q.enqueue({
      ...message,
      success,
      destinations: [destination, { ...destination, target: "b" }],
    });
    await q.dispatch();
    assert.equal(q.inspect("msg").success, true);
    assert.equal(audit.length, 4);
    assert.equal(q.archive(Date.now() + 1), 4);
    assert.equal(
      q.enqueue({
        ...message,
        success,
        destinations: [destination, { ...destination, target: "b" }],
      }),
      false,
    );
  }
});
test("scheduler uses limits and rechecks grants through the tool hook", async () => {
  let calls = 0;
  let done = Promise.withResolvers();
  const { queue, clock } = notifications({
    onEvent: (e) => {
      if (e.status !== "started") done.resolve(e.status);
    },
    authorize: () => true,
    manage: () => true,
    send: () => {
      calls++;
      return ok();
    },
    store: memoryStore(),
  });
  queue.enqueue({
    ...message,
    destinations: [{ target: "x", adapter: "notify" }],
  });
  const id = clock.schedule({ type: "dispatch", every: 60000 });
  try {
    for (let i = 0; i < 2; i++) {
      done = Promise.withResolvers();
      clock.runNow(id);
      assert.equal(await done.promise, "completed");
    }
    assert.equal(calls, 1);
    assert.equal(queue.inspect("msg").success, true);
  } finally {
    await clock.stop();
  }
});
test("hard exit after external side effect persists sending; restart never replays it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "outbox-")),
    path = join(dir, "db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 import {delivery,sqliteStore} from "@hagent/delivery";
 import {DatabaseSync} from "node:sqlite";
 import {appendFileSync} from "node:fs";
 const path=process.argv[1];
 const q=delivery({authorize:()=>true,adapters:{test:{send(){appendFileSync(path+".sent","x");process.exit(32)}}},store:sqliteStore(new DatabaseSync(path))});
 q.enqueue(${JSON.stringify(message)});
 await q.dispatch();`,
      path,
    ],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 32, child.stderr);
  const db = new DatabaseSync(path);
  try {
    let calls = 0;
    const q = make(
      () => {
        calls++;
        return ok();
      },
      { store: sqliteStore(db) },
    );
    assert.equal(get(q).status, "sending");
    await q.dispatch();
    q.interrupt("msg", "a", get(q).revision, op("stopped"));
    await q.dispatch();
    assert.equal(get(q).status, "unknown");
    assert.throws(
      () => q.retry("msg", "a", get(q).revision, op("retry")),
      /Unsafe/,
    );
    q.resolve("msg", "a", get(q).revision, "delivered", op("receipt"));
    await q.dispatch();
    assert.equal(calls, 0);
    assert.equal(readFileSync(path + ".sent", "utf8"), "x");
  } finally {
    db.close();
  }
});
test("two connections cannot send the same recipient twice, including after forced retry", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "multi-delivery-")),
    path = join(dir, "db");
  const a = new DatabaseSync(path),
    b = new DatabaseSync(path);
  t.after(() => {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let count = 0;
  const send = () => {
    count++;
    return count === 1 ? { status: "unknown" } : ok();
  };
  const one = make(send, { store: sqliteStore(a) }),
    two = make(send, { store: sqliteStore(b) });
  assert.throws(
    () => one.enqueue({ ...message, body: "unused" }),
    /Unexpected/,
  );
  one.enqueue(message);
  await Promise.all([one.dispatch(), two.dispatch()]);
  assert.equal(count, 1);
  const rev = get(one).revision;
  one.retry("msg", "a", rev, op("resend"), true);
  assert.throws(() => two.retry("msg", "a", rev, op("stale"), true), /Stale/);
  await Promise.all([one.dispatch(), two.dispatch()]);
  assert.equal(count, 2);
  assert.equal(one.inspect("msg").success, true);
});
test("deferred authorization is rechecked and cancellation on denial is terminal", async () => {
  for (const denied of ["cancel", "defer"]) {
    let time = 0,
      access = false,
      calls = 0;
    const q = make(
      () => {
        calls++;
        return ok();
      },
      { clock: () => time, authorize: () => access },
    );
    pending(q, { denied, delayMs: 20 });
    await q.dispatch();
    access = true;
    time = 10;
    await q.dispatch();
    assert.equal(calls, 0);
    time = 20;
    await q.dispatch();
    assert.equal(calls, denied === "defer" ? 1 : 0);
  }
});
