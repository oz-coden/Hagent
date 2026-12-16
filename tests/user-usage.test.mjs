import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { identity, everyone } from "@hagent/identity";
import {
  accounting,
  compactAccounting,
  BudgetExceeded,
  userLimits,
} from "@hagent/accounting";
import { createMetrics } from "@hagent/metrics";
import { scopes } from "@hagent/scope";
import { memory, memoryTools } from "@hagent/memory";
import { sqlite } from "@hagent/storage-sqlite";

test("role changes recalculate admission and reports without rewriting consumption", async (t) => {
  const db = sqlite(":memory:");
  t.after(() => db.close());
  const accounts = identity({
    pepper: randomBytes(32),
    store: db.table("accounts"),
  });
  const owner = await accounts.setup("owner", "local-example");
  const user = await accounts.create(owner.id, "sam", "local-example");
  const budget = db.table("budget");
  const ledger = compactAccounting(budget);
  const stats = createMetrics({
    store: db.table("metrics"),
    groups: [{ by: ["user", "tool"] }],
  });
  const plan = () =>
    userLimits({
      userId: user.id,
      period: "2026-12",
      allowance: accounts.allowance,
    });
  const transaction = ledger.begin("model", plan());
  ledger.finish(transaction, "completed", {
    cost: 4,
    usage: { totalTokens: 10 },
  });
  stats.observe({ user: user.id })({
    kind: "tool",
    name: "weather",
    status: "completed",
  });
  for (const [id, priority, calls] of [
    ["base", 1, 1],
    ["extra", 2, 2],
  ]) {
    accounts.setRole(owner.id, id, {
      id,
      name: id,
      priority,
      permissions: {},
      allowances: { calls },
    });
  }
  accounts.assign(owner.id, user.id, ["base"]);
  assert.throws(() => ledger.begin("model", plan()), BudgetExceeded);
  accounts.assign(owner.id, user.id, ["base", "extra"]);
  const second = ledger.begin("model", plan());
  ledger.finish(second, "failed");
  assert.throws(() => ledger.begin("model", plan()), BudgetExceeded);
  const ids = accounts.memberIds(["base", "extra"]);
  assert.deepEqual(ids, [user.id]);
  const restored = compactAccounting(budget);
  const report = restored.totalsForUsers([...ids, ...ids], {
    period: "2026-12",
  });
  assert.deepEqual(report, {
    calls: 2,
    knownTokens: 10,
    unknownTokens: 1,
    knownCost: 4,
    unknownCost: 1,
    tokens: undefined,
    cost: undefined,
  });
  assert.equal(restored.totalsForUsers(ids).calls, 2);
  assert.equal(restored.totalsForUsers(ids, { period: "2027-01" }).calls, 0);
  assert.equal(
    stats.totalsForUsers("tool", [...ids, ...ids], { tool: "weather" })
      .completed,
    1,
  );
  accounts.assign(owner.id, user.id, []);
  assert.deepEqual(accounts.memberIds(["base"]), []);
  assert.equal(
    restored.totalsForUsers(accounts.memberIds([everyone])).calls,
    2,
  );
  accounts.setEnabled(owner.id, user.id, false);
  assert.throws(plan);
  assert.equal(
    restored.totalsForUsers(accounts.memberIds([everyone])).calls,
    2,
  );
});

test("interface limits are independent and host caps apply even to unlimited users", () => {
  const ledger = accounting();
  const limits = (interfaceId) =>
    userLimits({
      userId: "a",
      interfaceId,
      period: "dec",
      allowance: (_, k) => (k === "calls" ? 1 : "unlimited"),
      host: [{ key: "host", calls: 2 }],
    });
  for (const name of ["web", "discord"]) {
    ledger.begin("model", limits(name));
    assert.throws(() => ledger.begin("model", limits(name)), BudgetExceeded);
  }
  assert.throws(
    () => ledger.begin("model", limits("cli")),
    (e) => e.key === "host",
  );
  assert.equal(ledger.totalsForUsers(["a"], { period: "dec" }).calls, 2);
  assert.equal(ledger.totalsForUsers(["a"], { interfaceId: "web" }).calls, 1);
  assert.equal(
    ledger.totalsForUsers(["a"], { period: "dec", interfaceId: "discord" })
      .calls,
    1,
  );
  assert.equal(ledger.totals().calls, 2);
  assert.throws(
    () => ledger.begin("test", userLimits({ userId: "b", allowance: () => 0 })),
    BudgetExceeded,
  );
});

test("memory tools enforce live directional, owner and operation checks", async (t) => {
  const db = sqlite(":memory:");
  t.after(() => db.close());
  const table = db.table("notes");
  const nodes = [{ id: "web" }, { id: "discord" }];
  const rule = {
    from: "web",
    to: "discord",
    resource: "memory",
    permissions: { read: true },
  };
  let policy = scopes(nodes, [rule]);
  let linked = true;
  const view = (scope, ownerId = "sam") =>
    memory(
      {
        scope,
        ownerId,
        conversationId: "original",
        access: (q) => policy.allows(q, () => linked),
      },
      table,
    );
  const web = view("web"),
    discord = view("discord");
  const note = discord.save("private");
  assert.deepEqual(memory({ scope: "discord" }, table).search(), []);
  const local = web.save("local");
  view("discord", "another").save("private");
  assert.deepEqual(discord.search(), [note]);
  assert.deepEqual(web.search("private"), [note]);
  assert.throws(() => web.update(note.id, "changed"));
  assert.throws(() => web.delete(note.id));
  assert.throws(() => web.move(local.id, "discord"));
  assert.deepEqual(web.search("local"), [local]);
  const [search] = memoryTools(web, ["search"]);
  const results = () =>
    search.execute(
      { query: "private" },
      { signal: new AbortController().signal },
    );
  discord.setEnabled(note.id, false);
  assert.deepEqual(await results(), []);
  assert.throws(() => discord.update(note.id, "changed"));
  assert.equal(discord.list()[0].enabled, false);
  discord.setEnabled(note.id, true);
  assert.equal((await results()).length, 1);
  linked = false;
  assert.deepEqual(await results(), []);
  linked = true;
  policy = scopes(nodes, [
    { ...rule, permissions: { read: true, create: true } },
  ]);
  web.move(local.id, "discord");
  assert.equal(discord.search("local")[0].conversationId, "original");
  assert.equal(discord.search("local")[0].ownerId, "sam");
  policy = scopes(nodes);
  assert.deepEqual(web.search(), []);
  discord.setEnabled(local.id, false);
  discord.remove(local.id);
  assert.equal(discord.list().length, 1);
});
