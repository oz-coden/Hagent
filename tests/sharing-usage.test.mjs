import test from "node:test";
import assert from "node:assert/strict";
import { accounting, usageReport, userLimits } from "@hagent/accounting";
import { sharing } from "@hagent/scope";
import { webHistory, linkedMemories } from "@hagent/interface-web";
const limits = (userId) =>
  userLimits({ userId, interfaceId: "web", allowance: () => undefined });
test("Reports enforce disclosure before grouping, deduplicate identities, preserve late settlement and independent points", async () => {
  const store = new Map(),
    ledger = accounting(store);
  const id = ledger.begin("private model", limits("a"), {
    interfaceId: "web",
    provider: "P",
    trigger: "manual",
    purpose: "summary",
  });
  ledger.finish(id, "completed", { usage: { totalTokens: 9 }, points: 8 });
  const other = ledger.begin("other", limits("b"));
  ledger.finish(other, "completed", { cost: 100, points: 50 });
  const date = Date.parse("2026-01-31T16:00:00Z");
  store.get(id).startedAt = date;
  const report = usageReport(ledger, {
    timezone: "Asia/Tokyo",
    now: () => date,
    pointUnit: "pt",
    costUnit: "hidden",
    limits: () => [
      { metric: "cost", used: 10, maximum: 100, period: "all" },
      { metric: "points", used: 8, maximum: 25, period: "month" },
    ],
    tools: () => [
      {
        at: date,
        event: { kind: "tool", status: "failed" },
        dimensions: { user: "a", interfaceId: "web" },
      },
    ],
  });
  const policy = {
    fields: ["calls", "points", "limits", "tools"],
    axes: ["interfaceId"],
  };
  const result = report(["a", "a"], policy, { by: "interfaceId" });
  assert.equal(result.period, "2026-02");
  assert.equal(result.total.calls, 1);
  assert.equal(result.total.points, 8);
  assert.equal(result.total.failed, 1);
  assert.equal(result.groups.length, 1);
  assert.equal(result.limits.length, 1);
  assert.equal(result.limits[0].remaining, 17);
  assert.doesNotMatch(
    JSON.stringify(result),
    /private|hidden|cost|model|tokens|other/,
  );
  assert.throws(() =>
    report(["a"], policy, { filter: { model: "private model" } }),
  );
  assert.throws(() => report(["a"], policy, { by: "provider" }));
  assert.equal(report([], policy).total.calls, 0);
  const all = {
    fields: ["input", "output", "tokens", "cost", "points"],
    axes: ["model"],
  };
  assert.equal(report(["a"], all).total.costMissing, 1);
  ledger.settle(id, { cost: 5 });
  const { total } = report(["a"], all);
  assert.equal(total.cost, 5);
  assert.equal(total.tokens, 9);
  assert.equal(total.inputMissing, 1);
  assert.equal(total.outputMissing, 1);
  assert.equal(total.points, 8);
  assert.equal(report(["a"], all, { month: "2026-01" }).total.tokens, 0);
  assert.throws(() => ledger.settle(id, { points: 9 }));
  const incomplete = usageReport(
    { records: () => [], totals: () => ({ calls: 1 }) },
    { timezone: "UTC" },
  )(["a"], all);
  assert.equal(incomplete.incomplete, true);
  assert.deepEqual(incomplete.total, {});
});
test("Points can be independent of pricing and usage, using host-selected rates", async () => {
  const ledger = accounting();
  const provider = ledger.wrap(
    {
      capabilities: { tools: false, streaming: false },
      async generate() {
        return { text: "ok" };
      },
    },
    { limits: limits("x"), tags: { purpose: "memory" }, points: () => 7 },
  );
  await provider.generate({ model: "m", signal: new AbortController().signal });
  const row = ledger.records()[0];
  assert.equal(row.points, 7);
  assert.equal(row.costState, "missing");
  assert.equal(row.tags.purpose, "memory");
});
test("Directional grants remain bounded by parent scopes, identity and the current link", () => {
  const bind = sharing();
  const context = webHistory(
    [{ id: "g", parent: null, name: "Group", settings: {} }],
    true,
  );
  context.nodes.push({ id: "external" });
  context.sources.push({
    scope: "external",
    interfaceId: "ext",
    name: "E",
    binding: "first",
    resources: { memory: ["agent", "manual"] },
    prelink: true,
  });
  context.rules = [
    {
      from: "web/g",
      to: "external",
      resource: "memory",
      permissions: { read: true },
    },
  ];
  const open = (id = "a", from = "web/g") => bind(id, from, context);
  const change = () =>
    open().change("external", "first", "memory", {
      uses: ["manual"],
      prelink: true,
    });
  change();
  const can = (view = open()) =>
    view.allows("external", "memory", "manual", true);
  assert.equal(can(), true);
  assert.equal(can(open("b")), false);
  assert.equal(can(open("a", "web")), false);
  assert.equal(open().allows("external", "memory", "agent"), false);
  context.nodes[0].policy = { memory: { readOutside: false } };
  assert.equal(can(), false);
  delete context.nodes[0].policy;
  context.sources.at(-1).binding = "again";
  assert.equal(can(), false);
  assert.throws(change);
});

test("Point limits survive archive and restart without changing tokens or cost totals", async (t) => {
  const { compactAccounting, BudgetExceeded } =
    await import("@hagent/accounting");
  const { sqlite } = await import("@hagent/storage-sqlite");
  const db = sqlite(":memory:");
  t.after(() => db.close());
  const table = db.table("points");
  let ledger = compactAccounting(table);
  const plan = userLimits({
    userId: "a",
    pointsKey: "units",
    allowance: (_, k) => (k === "units" ? 6 : undefined),
  });
  const id = ledger.begin("local", plan);
  assert.throws(() => ledger.begin("local", plan), BudgetExceeded);
  ledger.finish(id, "completed", { usage: { totalTokens: 3 }, cost: 1 });
  ledger.settle(id, { points: 6 });
  ledger = compactAccounting(table);
  assert.equal(ledger.pointTotalsForUsers(["a", "a"]).points, 6);
  assert.equal(ledger.totals().cost, 1);
  assert.throws(() => ledger.begin("local", plan), BudgetExceeded);
  const report = usageReport(ledger, { timezone: "UTC" })(
    ["a"],
    { fields: ["points", "calls"], axes: [] },
    { month: "all" },
  );
  assert.equal(report.total.points, 6);
  assert.equal(report.total.calls, 1);
  assert.equal(report.incomplete, true);
});

test("Pre-link records require an exact verified identity and personal scope", () => {
  const source = { binding: "generation", scope: "external" };
  const link = {
    binding: "generation",
    personalScope: "direct",
    externalOwner: "linked-user",
    linkedAt: 100,
  };
  const base = {
    format: 1,
    scope: "direct",
    ownerId: "linked-user",
    text: "note",
    createdAt: 20,
  };
  const rows = [
    base,
    { ...base, createdAt: 101 },
    { ...base, enabled: false },
    { ...base, ownerId: "foreign" },
    { ...base, scope: "server" },
    { ...base, createdAt: undefined },
  ];
  const store = new Map(
    rows.map((row, i) => [String(i), { ...row, id: String(i) }]),
  );
  const result = [...linkedMemories(store, "account", source, link)];
  assert.deepEqual(
    result.map((r) => r.earlier),
    [true, false],
  );
  assert.equal(store.get("0").ownerId, "linked-user");
  assert.equal(
    [...linkedMemories(store, "account", source, { ...link, binding: "new" })]
      .length,
    0,
  );
});
