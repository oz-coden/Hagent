import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accounting,
  chargeRevision,
  compactAccounting,
  decodeReviews,
  BudgetExceeded,
} from "@hagent/accounting";
import { sqlite } from "@hagent/storage-sqlite";
const review = (id, values, changeId = "r") => ({
  id,
  changeId,
  values,
  actor: "admin",
  source: "manual",
  reason: "statement",
});
const rule = { key: "owner", cost: 100, points: 50, tokens: 200 };
test("atomic revisions, replay, independent prices and points, redacted audit", () => {
  const audit = [];
  const l = accounting(undefined, {
    authorize: (r) => r.actor === "admin",
    audit: (r) => audit.push(r),
  });
  const id = l.begin("test", [rule]);
  l.finish(id, "completed", {
    usage: { totalTokens: 80, raw: { secret: "no" } },
    cost: 100,
    points: 40,
  });
  const a = { ...review(id, { cost: 80 }), revision: 0 };
  assert.throws(() => l.correct({ ...a, actor: "other" }), /denied/);
  assert.deepEqual(l.correct(a).delta, { cost: -20 });
  const b = {
    ...review(id, { cost: 85, tokens: 75, points: 20 }, "s"),
    revision: 1,
  };
  assert.throws(() => l.correct({ ...b, revision: 0 }), /Stale/);
  l.correct(b);
  l.correct(a);
  assert.throws(() => l.correct({ ...b, values: { cost: 55 } }), /Conflicting/);
  assert.equal(l.totals().cost, 85);
  assert.equal(l.totals("owner").tokens, 75);
  assert.equal(l.pointTotals().points, 20);
  assert.equal(l.totals().calls, 1);
  assert.equal(audit.length, 2);
  assert.equal(audit[0].before.cost, 100);
  assert.doesNotMatch(JSON.stringify(audit), /secret/);
});
test("reserve checks all estimates, block by default, allow and custom", () => {
  const l = accounting();
  const begin = (operationId, unresolved, estimate) =>
    l.begin("a", [{ ...rule, unresolved }], undefined, true, {
      operationId,
      estimate,
    });
  const a = begin("a", "reserve", { cost: 60, points: 40, tokens: 80 });
  l.finish(a, "failed");
  assert.throws(
    () => begin("b", "reserve", { cost: 41, points: 10, tokens: 10 }),
    BudgetExceeded,
  );
  assert.throws(() => begin("b", "block", {}), BudgetExceeded);
  assert.throws(() => begin("b", "reserve", {}), BudgetExceeded);
  begin("b", "reserve", { cost: 40, points: 10, tokens: 10 });
  begin("c", "allow", {});
  begin("d", (ctx) => ctx.missing === 3, {});
  assert.throws(() => begin("a", "allow", {}), /duplicate/);
  assert.equal(l.totals().calls, 4);
});
test("compact restart, interrupted submission, import, replay and recovery", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "review-"));
  const path = join(dir, "db");
  let db = sqlite(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const open = () =>
    compactAccounting(db.table("charges"), {
      recalculatePoints: (r) => r.cost * 2,
    });
  let l = open();
  const id = l.begin("test", [rule], undefined, true, {
    operationId: "op",
    provider: "fake",
  });
  l.mark(id, "sending", "provider-id");
  db.close();
  db = sqlite(path);
  l = open();
  assert.equal(l.outstanding()[0].submission, "unknown");
  const [r] = decodeReviews(
    "id,changeId,tokens,cost,points\n" + id + ",r,12,4,6",
    "csv",
    "admin",
    "statement",
  );
  l.reconcile(r);
  l.pauseRecovery();
  assert.deepEqual(await l.recover(() => assert.fail()), []);
  l.resumeRecovery();
  assert.equal(
    (
      await l.recover(async (row) => ({
        ...review(row.id, {}, "provider"),
        submission: "accepted",
        requestId: "provider-id",
      }))
    )[0].status,
    "settled",
  );
  assert.deepEqual(l.outstanding(), []);
  l.correct({ ...review(id, { cost: 2 }, "refund"), revision: 2 });
  db.close();
  db = sqlite(path);
  l = open();
  l.reconcile(r);
  assert.equal(l.totals().cost, 2);
  assert.equal(l.pointTotals().points, 4);
  assert.equal(l.records()[0].reviews.length, 3);
  assert.throws(
    () => l.begin("test", [], undefined, false, { operationId: "op" }),
    /duplicate/,
  );
});
test("provider wrap links response id, pricing failures stay recoverable", async () => {
  const l = accounting();
  const p = l.wrap(
    {
      capabilities: {},
      async generate(r) {
        r.onUsage({ totalTokens: 10 });
        return { text: "", metadata: { id: "ext" } };
      },
    },
    {
      limits: [],
      tracking: () => ({ operationId: "a" }),
      requestId: (r) => r.metadata.id,
      price() {
        throw Error("unknown");
      },
    },
  );
  await assert.rejects(
    p.generate({
      model: "m",
      signal: new AbortController().signal,
      onUsage() {},
    }),
    /unknown/,
  );
  const [row] = l.outstanding();
  assert.equal(row.tracking.requestId, "ext");
  assert.equal(row.submission, "accepted");
  const [r] = decodeReviews(
    JSON.stringify([{ id: row.id, changeId: "import", values: { cost: 2 } }]),
    "json",
    "operator",
    "price",
  );
  l.reconcile(r);
  assert.equal(l.totals().cost, 2);
});
test("overdue reporting, lookup failure isolation, limits and failed write retry", async () => {
  const rows = new Map();
  let fail = false,
    ids = [];
  const l = accounting(
    {
      get: (k) => rows.get(k),
      values: () => rows.values(),
      set(k, v) {
        if (fail) throw Error("disk");
        rows.set(k, v);
      },
    },
    {
      maxUnknown: 2,
      onOverdue: (v) => {
        ids = v;
      },
    },
  );
  const a = l.begin("a", [{ key: "k" }]),
    b = l.begin("b", [{ key: "k" }]);
  l.finish(a, "failed");
  l.finish(b, "failed");
  assert.throws(
    () => l.begin("c", [{ key: "k", cost: 20, unresolved: "allow" }]),
    BudgetExceeded,
  );
  fail = true;
  assert.throws(() => l.reconcile(review(a, { cost: 2 })), /disk/);
  fail = false;
  assert.equal(l.totals().knownCost, 0);
  const results = await l.recover((row) => {
    if (row.id === b) throw Error("lookup");
    return review(a, { tokens: 5, cost: 2 });
  });
  assert.deepEqual(ids, [a, b]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["settled", "failed"],
  );
  assert.equal(l.totals().knownCost, 2);
});
test("pruning audit details retains replay protection and the revision", () => {
  const l = accounting();
  const id = l.begin("a", []);
  l.finish(id, "failed");
  const r = review(id, { cost: 3 });
  l.reconcile(r);
  assert.equal(l.archiveReviews(Date.now() + 1), 1);
  assert.throws(() => l.reconcile(r), /Archived/);
  l.correct({ ...review(id, { cost: 1 }, "next"), revision: 1 });
  assert.equal(l.totals().cost, 1);
});

test("late settlement invalidates earlier corrections across restart and archival", () => {
  const store = new Map();
  let l = accounting(store);
  const id = l.begin("test", []);
  l.finish(id, "failed");
  const first = l.records()[0];
  assert.equal(chargeRevision(first), 0);
  l.settle(id, {});
  assert.equal(chargeRevision(l.records()[0]), 0);
  l.settle(id, { cost: 100 });
  l = accounting(store);
  const stale = { ...review(id, { cost: 5 }), revision: chargeRevision(first) };
  assert.throws(() => l.correct(stale), /Stale/);
  assert.equal(l.totals().cost, 100);
  const current = l.records()[0];
  assert.equal(chargeRevision(current), 1);
  l.correct({ ...stale, revision: chargeRevision(current) });
  assert.equal(l.totals().cost, 5);
  l.archiveReviews(Date.now() + 1);
  assert.equal(chargeRevision(l.records()[0]), 2);
  assert.throws(() => l.settle(id, { cost: 200 }), /Already settled/);
  assert.equal(chargeRevision(l.records()[0]), 2);
});
