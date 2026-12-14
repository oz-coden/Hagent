import test from "node:test";
import assert from "node:assert/strict";
import { openStore } from "@hargeness/storage-sqlite";
import { join } from "node:path";
import { fixture, submission } from "./studio-fixture.mjs";
import { openProject } from "../apps/studio/service.mjs";
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";

const owner = { principal: "me", scope: "a", audience: "self" };
const other = { ...owner, principal: "other" };
const limits = {
  service: "search",
  minute: 10,
  day: 20,
  principalDay: 12,
  scopeDay: 14,
  taskDay: 13,
  month: 30,
  monthlyMicros: 1000,
  requestMicros: 2,
  unitMicros: 3,
  maxUnits: 2,
};
const rate = {
  provider: "p",
  model: "m",
  inputPerK: 1000,
  outputPerK: 2000,
  settlement: "reported",
};
function context(attrs = {}) {
  return {
    ...owner,
    run: "a",
    intent: "a",
    signal: AbortSignal.timeout(60000),
    deadlineMs: Date.now() + 60000,
    ...attrs,
  };
}
async function setup(t, options = {}) {
  const f = fixture(),
    o = {
      path: join(f.state, "test.sqlite"),
      owner,
      monthlyTokens: 100000,
      runTokens: 10000,
      prices: { monthlyMicros: 10000, runMicros: 2000, rates: [rate] },
      services: [limits],
      ...options,
    };
  let db = openStore(o);
  t.after(async () => {
    await db.close();
    await f.clean();
  });
  for (const run of ["a", "b", "c", "d"]) {
    await db.admission.admit(owner, run, false, run, run);
    await db.records.append({ type: "started", run, seq: 1 });
  }
  return {
    db,
    async restart() {
      await db.close();
      return (db = openStore(o));
    },
  };
}
const a = (id, run = id) => ({
  id,
  identity: owner,
  run,
  provider: "p",
  model: "m",
  budgetGroup: "shared",
  inputBytes: 100,
  maxOutput: 100,
  messageCount: 1,
  images: 0,
});
const receipt = (generation, amount) => ({
  generation,
  charge: "reported",
  usage: {
    input: 55,
    output: 20,
    cached: 10,
    reasoning: 5,
    cost: amount === null ? null : { currency: "USD", amount },
  },
});
async function charge(db, id, e) {
  await db.accounting.reserve(a(id));
  await db.accounting.submit(id);
  await db.accounting.observe(id, e);
  await db.accounting.finish(id, e);
}
test("shared group, exact decimal charge and independent run limits across providers", async (t) => {
  const { db } = await setup(t, {
    prices: {
      monthlyMicros: 2000,
      runMicros: 1500,
      groupMicros: 1000,
      rates: [rate, { ...rate, provider: "other" }],
    },
  });
  const both = await Promise.allSettled([
    db.accounting.reserve(a("a")),
    db.accounting.reserve({ ...a("b"), provider: "other" }),
  ]);
  assert.deepEqual(
    both.map((x) => x.status),
    ["fulfilled", "rejected"],
  );
  await db.accounting.submit("a");
  await db.accounting.finish("a", receipt("G", "0.0015000000001"));
  assert.equal(db.spending(owner).spent, 1501);
  await assert.rejects(db.accounting.reserve({ ...a("b"), provider: "other" }));
  assert.equal(db.ledger.report(owner).length, 1);
  assert.throws(() => db.ledger.report(other));
});
test("duplicate generation links only matching receipts, isolates contradictory charges and journals adjustments", async (t) => {
  const { db } = await setup(t);
  await charge(db, "a", receipt("gen", "0.000021"));
  await charge(db, "b", receipt("gen", "0.000021"));
  await charge(db, "c", receipt("gen", "0.000022"));
  assert.equal(db.spending(owner).spent, 21);
  assert.equal(db.spending(owner).reserved, 588);
  assert.equal(db.ledger.report(owner, { run: "b" })[0].linked, "a");
  assert.equal(
    db.ledger.report(owner, { pending: true })[0].evidence.conflict,
    "duplicate-generation",
  );
  assert.throws(() => db.ledger.adjust(other, "c", "op", "proof", 0));
  db.ledger.adjust(owner, "c", "op", "proof", 0);
  db.ledger.adjust(owner, "c", "op", "proof", 0);
  assert.throws(() => db.ledger.adjust(owner, "c", "op", "proof", 5));
  assert.equal(db.ledger.report(owner, { run: "c" })[0].adjustments.length, 1);
  assert.equal(db.spending(owner).reserved, 0);
});
test("pending across UTC months, confirmed generation and replayed lookup", async (t) => {
  const { db, restart } = await setup(t);
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-31T23:59:59Z"),
  });
  await charge(db, "a", receipt("one", null));
  assert.equal(db.spending(owner).reserved, 588);
  t.mock.timers.tick(2000);
  const next = await restart();
  assert.equal(next.spending(owner).reserved, 588);
  assert.throws(() => next.ledger.reconcile(owner, "a", receipt("wrong", "1")));
  const e = receipt("one", "0.000033");
  next.ledger.reconcile(owner, "a", e);
  next.ledger.reconcile(owner, "a", e);
  assert.equal(next.spending(owner).spent, 33);
  assert.equal(next.spending(owner).reserved, 0);
  assert.equal(next.ledger.report(owner)[0].settled, "2027-01");
  assert.throws(() => next.ledger.reconcile(owner, "a", receipt("one", "0")));
});
test("external service tickets share rolling windows, UTC limits and spend through interruption", async (t) => {
  const { db, restart } = await setup(t, {
    services: [{ ...limits, minute: 1, monthlyMicros: 16 }],
  });
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-31T23:58:30Z"),
  });
  const c = context();
  await assert.rejects(db.external.take("bad", c));
  await assert.rejects(db.external.take("search", context(other)));
  const id = await db.external.take("search", c);
  await db.external.finish(id, "ok", 1);
  await assert.rejects(db.external.finish(id, "ok", 1));
  t.mock.timers.tick(60000);
  await assert.rejects(db.external.take("search", c));
  t.mock.timers.tick(1);
  const interrupted = await db.external.take("search", c);
  assert.equal(db.services.report(owner)[0].spent, 5);
  const next = await restart();
  assert.equal(next.services.pending(owner)[0].ticket, interrupted);
  assert.equal(next.services.report(owner)[0].reserved, 8);
  t.mock.timers.tick(60001);
  assert.equal(next.services.report(owner)[0].calls, 0);
  const id2 = await next.external.take("search", c);
  await next.external.finish(id2, "ok", null);
  assert.equal(next.services.report(owner)[0].reserved, 16);
  t.mock.timers.tick(60001);
  await assert.rejects(next.external.take("search", c));
  next.services.resolve(owner, interrupted, 0, "no charge confirmed");
  const third = await next.external.take("search", c);
  await next.external.finish(third, "interrupted", null);
  assert.equal(next.services.pending(owner).length, 2);
});
test("service policy covers distinct principals, scopes, task and zero windows", async (t) => {
  for (const [k, c] of [
    ["principalDay", { scope: "b" }],
    ["scopeDay", { principal: "b" }],
    ["taskDay", { principal: "b", scope: "b" }],
    ["day", {}],
    ["month", {}],
  ]) {
    const { db } = await setup(t, {
      services: [
        { ...limits, [k]: 1 },
        { ...limits, service: "disabled", day: 0 },
      ],
      authorizeService: () => true,
    });
    await assert.rejects(db.external.take("disabled", context()));
    const id = await db.external.take("search", context({ task: "same" }));
    await db.external.finish(id, "failed", null);
    await assert.rejects(
      db.external.take("search", context({ ...c, task: "same" })),
    );
    assert.equal(db.services.report(owner)[0].calls, 1);
  }
});
test("memory checks provenance, audience and live origin, removes sharing on correction, enforces opt-out and erasure", async (t) => {
  let published = true;
  const { db, restart } = await setup(t, {
    memory: {
      limit: 2,
      sharedWriter: () => true,
      publicOrigin: () => published,
    },
  });
  const m = db.memory,
    c = context(),
    src = {
      author: "me",
      subject: "me",
      origin: "thread",
      original: "Public note. Private suffix",
      public: true,
      excerpt: "Public note.",
    };
  const stale = m.issue(c, src);
  m.enable(owner, false);
  m.enable(owner, true);
  assert.throws(() => m.remember(c, stale, src.original, true));
  assert.throws(() => m.remember(c, m.issue(c, src), "Private suffix", true));
  const handle = m.issue(c, src);
  assert.throws(() => m.remember(c, {}, "Public note."));
  const id = m.remember(c, handle, src.original, true);
  assert.throws(() => m.remember(c, handle, "Public note."));
  assert.throws(() =>
    m.remember({ ...c, run: "b" }, m.issue(c, src), "Public note."),
  );
  assert.throws(() => m.issue(c, { ...src, author: "other" }));
  assert.equal(m.search(other, "suffix", "thread").length, 0);
  assert.equal(m.search(other, "", "thread")[0].text, "Public note.");
  assert.equal(m.search(other, "", "elsewhere").length, 0);
  assert.equal(m.search({ ...other, scope: "else" }, "", "thread").length, 0);
  published = false;
  assert.deepEqual(m.search(other, "", "thread"), []);
  published = true;
  m.update(owner, id, 1, "Corrected");
  assert.deepEqual(m.search(other, "", "thread"), []);
  assert.throws(() => m.update(owner, id, 1, "lost"));
  assert.throws(() => m.remove(other, id, 2));
  const second = m.add(owner, "e\u0301");
  assert.equal(second, m.add(owner, " é "));
  assert.throws(() => m.add(owner, "third"));
  m.enable(owner, false);
  assert.deepEqual(m.search(owner, ""), []);
  assert.throws(() => m.add(owner, "third"));
  const p = (await restart()).memory;
  p.enable(owner, true);
  assert.equal(p.search(owner, "corrected")[0].id, id);
  p.remove(owner, id, 2);
  p.forget(owner);
  assert.equal(p.deletions(owner).length, 2);
  assert.deepEqual(p.search(owner, ""), []);
});
test("Studio preserves selected reference only in the intended turn, checks revision and stopped billing CLI", async (t) => {
  const f = fixture();
  let h;
  const requests = [];
  t.after(async () => {
    await h?.close();
    await f.clean();
  });
  const synthetic = {
    id: "s",
    features: () => ({
      inputs: ["text", "reference"],
      tools: true,
      stream: true,
      choice: ["none", "auto"],
      options: [],
      retention: [],
      continuation: "replay",
    }),
    async request(q) {
      requests.push(q);
      return {
        kind: "turn",
        finish: "stop",
        content: [{ kind: "text", text: "from note" }],
        calls: [],
        evidence: { charge: "possible" },
      };
    },
  };
  h = await openProject(f.p, f.state, { synthetic });
  const [note] = h.memory({ op: "add", text: "project memo" });
  const r = { ...submission("test"), memoryRef: note.id + "@1" };
  const run = await h.submit(r);
  while ((await h.snapshot(r)).active) await wait(5);
  assert.equal(requests[0].messages.at(-1).content[1].text, "project memo");
  h.memory({ op: "update", id: note.id, version: 1, text: "new memo" });
  await h.close();
  h = await openProject(f.p, f.state, { synthetic });
  assert.deepEqual(await h.submit(r), run);
  await assert.rejects(
    h.submit({ ...submission("new", r.thread), memoryRef: r.memoryRef }),
    { status: 409 },
  );
  await h.submit(submission("follow", r.thread));
  while ((await h.snapshot(r)).active) await wait(5);
  assert.equal(requests[1].messages.length, 1);
  await h.close();
  h = null;
  const cli = (...args) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ["apps/studio/billing.mjs", "sample", ...args],
        { env: { PATH: process.env.PATH, HARGENESS_STATE: f.state } },
      ),
    );
  const pending = cli("pending");
  assert.equal(pending.attempts.length, 2);
  cli("adjust", pending.attempts[0].id, "manual1", "confirmation", "12");
  assert.equal(cli("pending").attempts.length, 1);
});

import { DatabaseSync } from "node:sqlite";
test("upgrade retains pre-ledger costs and outstanding submissions without replay", async (t) => {
  const f = fixture(),
    path = join(f.state, "old.sqlite");
  const options = {
    owner,
    path,
    monthlyTokens: 50000,
    runTokens: 10000,
    prices: { monthlyMicros: 10000, runMicros: 2000, rates: [rate] },
  };
  let db = openStore(options);
  t.after(async () => {
    await db.close();
    await f.clean();
  });
  await db.admission.admit(owner, "a", false, "a", "a");
  await db.records.append({ type: "started", run: "a", seq: 1 });
  await charge(db, "a", receipt("g", "0.000125"));
  await db.accounting.reserve(a("b", "a"));
  await db.accounting.submit("b");
  await db.close();
  const old = new DatabaseSync(path);
  old.exec(
    "DROP TABLE adjustments;DROP TABLE confirmations;DROP TABLE billing;ALTER TABLE turns DROP COLUMN memoryRef;DROP TABLE service_calls;DROP TABLE notes;DROP TABLE forgotten;DROP TABLE optout",
  );
  old.close();
  for (let n = 0; n < 2; n++) {
    db = openStore(options);
    assert.equal(db.spending(owner).spent, 125);
    assert.equal(db.spending(owner).reserved, 588);
    assert.equal(db.ledger.report(owner, { pending: true })[0].id, "b");
    assert.equal(db.ledger.report(owner).length, 2);
    if (!n) await db.close();
  }
});

test("non-billable usage counts tokens and inconsistent counters keep the remaining hold", async (t) => {
  const { db } = await setup(t);
  await charge(db, "a", {
    charge: "none",
    proof: "offline",
    usage: { input: 4, output: 3, cached: null, reasoning: null, cost: null },
  });
  assert.equal((await db.report(owner)).input, 4);
  assert.equal(db.spending(owner).spent, 0);
  await db.accounting.reserve(a("b"));
  await db.accounting.submit("b");
  await db.accounting.observe("b", receipt("G", null));
  const e = receipt("G", "0.000011");
  e.usage.input = 2;
  await db.accounting.finish("b", e);
  const r = db.ledger.report(owner, { pending: true })[0];
  assert.ok(r.tokenHold > 0);
  assert.equal(r.reserved, 588);
});
