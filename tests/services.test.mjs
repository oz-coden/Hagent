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
    async restart(legacySql) {
      await db.close();
      if (legacySql) {
        const old = new DatabaseSync(o.path);
        try {
          old.exec(legacySql);
        } finally {
          old.close();
        }
      }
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
  const open = cli("pending").attempts;
  assert.equal(open.length, 2);
  assert.equal(open[0].moneyState, "adjusted");
  assert.equal(open[0].usageState, "pending");
  assert.equal(open[0].spent, 12);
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
  await db.accounting.observe("b", {
    charge: "possible",
    generation: "legacy",
  });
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
    const row = db.ledger.report(owner, { pending: true })[0];
    assert.equal(row.generation, "legacy");
    assert.equal(row.service, null);
    if (!n) await db.close();
  }
  db.ledger.reconcile(owner, "b", receipt("legacy", "0.000042"));
  assert.equal(db.spending(owner).spent, 167);
  assert.equal(db.spending(owner).reserved, 0);
  assert.equal(db.ledger.report(owner, { pending: true }).length, 0);
});

// The old adjust operation marked every adjusted attempt finished, including
// releases. Recreate just that transition with the store closed.
const legacyAdjust = `UPDATE attempts SET state='finished'
  WHERE id IN (SELECT id FROM adjustments)`;

for (const missing of ["input", "output"]) {
  test(`upgrade restores missing ${missing} below, at and above the reservation`, async (t) => {
    t.mock.timers.enable({
      apis: ["Date"],
      now: Date.parse("2026-12-31T23:59:59Z"),
    });
    const { db, restart } = await setup(t);
    const ids = ["a", "b", "c"];
    const known = missing === "input" ? "output" : "input";
    const receipts = ids.map((id, i) => {
      const e = receipt(id, "0.000042");
      e.usage[known] = 487 + i;
      return e;
    });
    for (const [i, id] of ids.entries()) {
      const partial = structuredClone(receipts[i]);
      partial.usage[missing] = null;
      partial.usage.cost = null;
      await charge(db, id, partial);
      db.ledger.adjust(owner, id, "first-" + id, "initial", 90);
      db.ledger.adjust(owner, id, "last-" + id, "invoice", 99);
    }
    const rows = (d) => d.ledger.report(owner, { pending: true });
    const before = rows(db);
    assert.deepEqual(
      before.map((r) => r.tokenHold),
      [0, 0, 1],
    );
    assert.equal(db.spending(owner).spent, 297);
    t.mock.timers.tick(2000);
    const migrated = await restart(legacyAdjust);
    assert.deepEqual(rows(migrated), before);
    const next = await restart();
    assert.deepEqual(rows(next), before);
    for (const [i, id] of ids.entries())
      next.ledger.reconcile(owner, id, receipts[i]);
    const settled = next.ledger.report(owner);
    assert.deepEqual(rows(next), []);
    for (const [i, r] of settled.entries()) {
      assert.deepEqual(
        [r.state, r.usageState, r.moneyState, r.spent, r.settled, r.tokenHold],
        ["finished", "measured", "adjusted", 99, "2026-12", 0],
      );
      assert.deepEqual(r.adjustments, before[i].adjustments);
      assert.equal(r[known], before[i][known]);
      assert.equal(r[missing], receipts[ids.indexOf(r.id)].usage[missing]);
    }
    const reopened = await restart();
    for (const [i, id] of ids.entries())
      reopened.ledger.reconcile(owner, id, receipts[i]);
    assert.deepEqual(reopened.ledger.report(owner), settled);
    assert.equal(reopened.spending(owner).spent, 0);
    assert.deepEqual((await restart()).ledger.report(owner), settled);
  });
}

test("upgrade leaves measured, linked, unsent and non-billable attempts out of pending", async (t) => {
  const { db, restart } = await setup(t);
  await charge(db, "a", receipt("g", "0.000042"));
  await charge(db, "b", receipt("g", "0.000042"));
  db.ledger.adjust(owner, "a", "invoice", "corrected", 99);
  await db.accounting.reserve(a("c"));
  await db.accounting.finish("c", { charge: "none" });
  await charge(db, "d", { generation: "free", charge: "possible" });
  db.ledger.reconcile(owner, "d", {
    generation: "free",
    charge: "none",
    proof: "void",
  });
  for (const id of ["c", "d"])
    db.ledger.adjust(owner, id, "void-" + id, "verified", 0);
  const migrated = await restart(legacyAdjust);
  const rows = migrated.ledger.report(owner);
  assert.deepEqual(migrated.ledger.report(owner, { pending: true }), []);
  assert.deepEqual(
    rows.map((r) => r.usageState),
    ["released", "released", "linked", "measured"],
  );
  assert.equal(rows.find((r) => r.id === "b").linked, "a");
  assert.equal(migrated.spending(owner).spent, 99);
  assert.deepEqual((await restart()).ledger.report(owner), rows);
});

test("upgrade distinguishes partial and interrupted usage from releases without a generation", async (t) => {
  const { db, restart } = await setup(t);
  const usage = {
    input: 489,
    output: null,
    cached: null,
    reasoning: null,
    cost: null,
  };
  await charge(db, "a", { charge: "reported", usage });
  await db.accounting.reserve(a("b"));
  await db.accounting.submit("b");
  await db.accounting.reserve(a("c"));
  await charge(db, "d", { charge: "none", proof: "offline", usage });
  const recovered = await restart();
  for (const id of ["a", "b", "c", "d"])
    recovered.ledger.adjust(owner, id, "op-" + id, "verified", 0);
  const migrated = await restart(legacyAdjust);
  assert.deepEqual(
    migrated.ledger.report(owner).map((r) => r.usageState),
    ["released", "released", "pending", "pending"],
  );
  assert.deepEqual(
    migrated.ledger
      .report(owner, { pending: true })
      .map((r) => [r.id, r.tokenHold, r.generation]),
    [
      ["b", 488, null],
      ["a", 0, null],
    ],
  );
  assert.throws(() =>
    migrated.ledger.reconcile(owner, "a", receipt("unknown", "0")),
  );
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
test("a reservation crossing UTC admission competes for the new money budget at submit", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-31T23:59:59.995Z"),
  });
  for (const order of [
    ["a", "b"],
    ["b", "a"],
  ]) {
    const { db } = await setup(t, {
      prices: { monthlyMicros: 600, runMicros: 1000, rates: [rate] },
    });
    await db.accounting.reserve(a("a"));
    t.mock.timers.tick(10);
    assert.equal(db.spending(owner).remaining, 600);
    for (const id of order) {
      if (id === "a") {
        if (order[0] === id) await db.accounting.submit(id);
        else {
          await assert.rejects(db.accounting.submit(id));
          await db.accounting.finish(id, { charge: "possible" });
          const row = db.ledger.report(owner, { run: id })[0];
          assert.deepEqual(
            [row.state, row.tokenHold, row.reserved],
            ["released", 0, 0],
          );
        }
      } else if (order[0] === id) {
        await db.accounting.reserve(a(id));
        await db.accounting.submit(id);
      } else await assert.rejects(db.accounting.reserve(a(id)));
    }
    assert.equal(db.spending(owner).reserved, 588);
    assert.equal((await db.report(owner)).held, order[0] === "a" ? 0 : 488);
    if (order[0] === "a")
      t.mock.timers.tick(Date.parse("2027-01-31T23:59:59.995Z") - Date.now());
  }
});

test("confirmation supplements missing fields atomically without replacing observed counters, price, route or charge class", async (t) => {
  const { db, restart } = await setup(t);
  const before = { ...receipt("g", null), actualModel: "m", supplier: "s" };
  before.usage.details = { audio: 3 };
  await charge(db, "a", before);
  const d = await restart(),
    row = () => d.ledger.report(owner, { run: "a" })[0],
    snapshot = row();
  const e = receipt("g", "0.000042");
  for (const wrong of [
    { ...e, usage: "invalid" },
    { ...e, supplier: "other" },
    { ...e, actualModel: "other" },
    ...["input", "output", "reasoning", "cached"].flatMap((k) =>
      [0, 80].map((v) => ({ ...e, usage: { ...e.usage, [k]: v } })),
    ),
    { ...e, usage: { ...e.usage, details: { audio: 4 } } },
    { ...e, charge: "none", proof: "void" },
    { generation: "g", charge: "none", proof: "void" },
  ]) {
    assert.throws(() => d.ledger.reconcile(owner, "a", wrong));
    assert.deepEqual(row(), snapshot);
  }
  const fill = {
    ...e,
    usage: {
      input: null,
      output: null,
      cached: null,
      reasoning: null,
      cost: e.usage.cost,
    },
  };
  d.ledger.reconcile(owner, "a", fill);
  d.ledger.reconcile(owner, "a", {
    charge: "reported",
    usage: fill.usage,
    generation: "g",
  });
  assert.deepEqual(row().evidence, {
    ...before,
    usage: { ...before.usage, cost: e.usage.cost },
  });
  assert.equal(row().spent, 42);
});
test("a confirmed price can precede usage and is compared before rounding", async (t) => {
  const { db } = await setup(t);
  const partial = receipt("g", "0.0000419");
  partial.usage.input = null;
  await charge(db, "a", partial);
  assert.equal(db.spending(owner).spent, 42);
  assert.throws(() =>
    db.ledger.reconcile(owner, "a", receipt("g", "0.0000418")),
  );
  assert.throws(() =>
    db.ledger.reconcile(owner, "a", {
      ...receipt("g", "0.0000419"),
      charge: "none",
      proof: "void",
    }),
  );
  db.ledger.reconcile(owner, "a", receipt("g", null));
  assert.equal(
    db.ledger.report(owner)[0].evidence.usage.cost.amount,
    "0.0000419",
  );
  assert.equal(db.spending(owner).spent, 42);
  await charge(db, "b", { charge: "possible", generation: "b" });
  assert.throws(() =>
    db.ledger.reconcile(owner, "b", {
      ...receipt("b", "0.000001"),
      charge: "none",
      proof: "free",
    }),
  );
  db.ledger.reconcile(owner, "b", {
    generation: "b",
    charge: "none",
    proof: "free",
  });
  assert.equal(db.ledger.report(owner)[0].state, "released");
});

test("matching generation elects one charge in either finish order and after recovery", async (t) => {
  for (const first of ["a", "b"])
    for (const recover of [false, true]) {
      const { db, restart } = await setup(t);
      const e = {
        ...receipt("shared", "0.000042"),
        actualModel: "m",
        supplier: "supplier",
      };
      for (const id of ["a", "b"]) {
        await db.accounting.reserve(a(id));
        await db.accounting.submit(id);
        await db.accounting.observe(id, e);
      }
      const d = recover ? await restart() : db;
      for (const id of [first, first === "a" ? "b" : "a"]) {
        if (!recover) await d.accounting.finish(id, e);
        d.ledger.reconcile(owner, id, e);
        d.ledger.reconcile(owner, id, e);
      }
      const next = await restart(),
        rows = next.ledger.report(owner),
        usage = await next.report(owner);
      assert.deepEqual(
        [usage.input, usage.output, usage.held, usage.pending],
        [55, 20, 0, 0],
      );
      assert.equal(next.spending(owner).spent, 42);
      assert.equal(next.spending(owner).reserved, 0);
      assert.equal(rows.find((r) => r.id !== first).linked, first);
    }
});

test("an invoice and its settlement month survive late token reconciliation", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-31T23:59:59Z"),
  });
  const { db, restart } = await setup(t);
  await charge(db, "a", { charge: "possible", generation: "g" });
  db.ledger.adjust(owner, "a", "op", "invoice", 99);
  const original = db.ledger.report(owner)[0];
  t.mock.timers.tick(2000);
  const d = await restart(),
    pending = d.ledger.report(owner, { pending: true })[0];
  assert.deepEqual(
    [
      pending.tokenHold,
      pending.reserved,
      pending.moneyState,
      pending.usageState,
    ],
    [488, 0, "adjusted", "pending"],
  );
  assert.throws(() =>
    d.ledger.reconcile(owner, "a", {
      charge: "none",
      proof: "void",
      generation: "g",
    }),
  );
  const e = receipt("g", "0.000042");
  d.ledger.reconcile(owner, "a", e);
  const next = await restart();
  next.ledger.reconcile(owner, "a", e);
  next.ledger.adjust(owner, "a", "op", "invoice", 99);
  const row = next.ledger.report(owner)[0];
  assert.deepEqual(
    [
      row.state,
      row.usageState,
      row.moneyState,
      row.input,
      row.output,
      row.tokenHold,
      row.spent,
      row.settled,
    ],
    ["finished", "measured", "adjusted", 55, 20, 0, 99, "2026-12"],
  );
  assert.deepEqual(row.adjustments, original.adjustments);
  assert.equal(next.ledger.report(owner, { pending: true }).length, 0);
  assert.equal(next.spending(owner).spent, 0);
});

test("known minimum overrides zero estimate, while variable and free tickets permit zero", async (t) => {
  const zero = { ...limits, maxUnits: 0, requestMicros: 0, monthlyMicros: 0 };
  const names = ["web_fetch", "weather"];
  const { db } = await setup(t, {
    services: [
      ...names.map((service) => ({ ...zero, service })),
      { ...zero, service: "variable" },
      { ...zero, service: "free", unitMicros: 0 },
      { ...zero, service: "low", monthlyMicros: 3 },
    ],
  });
  for (const service of names)
    await assert.rejects(db.external.take(service, context(), 1));
  await db.external.finish(
    await db.external.take("variable", context()),
    "ok",
    0,
  );
  const id = await db.external.take("low", context(), 1);
  assert.equal(db.services.report(owner).at(-1).reserved, 3);
  await db.external.finish(id, "ok", 0);
  assert.equal(db.services.report(owner).at(-1).spent, 0);
  const next = await db.external.take("low", context(), 1);
  await db.external.finish(next, "ok", 1);
  assert.equal(db.services.report(owner).at(-1).spent, 3);
  await db.external.finish(
    await db.external.take("free", context(), 1),
    "ok",
    1,
  );
});
test("ordinary external usage belongs to the start month and a late resolution also counts in its resolution month", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-31T23:59:59Z"),
  });
  const { db } = await setup(t);
  const regular = await db.external.take("search", context()),
    late = await db.external.take("search", context());
  await db.external.finish(late, "interrupted", null);
  t.mock.timers.tick(2000);
  await db.external.finish(regular, "ok", 1);
  const row = () => db.services.report(owner)[0];
  assert.deepEqual(
    [row().calls, row().units, row().spent, row().reserved],
    [0, 0, 0, 8],
  );
  db.services.resolve(owner, late, 4, "invoice");
  assert.deepEqual([row().spent, row().reserved], [4, 0]);
});
