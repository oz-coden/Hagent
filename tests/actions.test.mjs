import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { createAgent } from "hargeness";
import { call, calls, ok, input, route } from "./fixture.mjs";
import { square } from "../apps/local/demo.mjs";

const write = {
  ...square,
  name: "save",
  effect: "write",
  approval: "interactive",
  async plan(normalized) {
    return { normalized, resource: "file", family: "edit" };
  },
  async perform(plan) {
    return { value: plan.normalized, receipt: "verified" };
  },
};
delete write.invoke;
const request = (id, n = 1) => call(id, "save", JSON.stringify({ n }));
function scenario({
  authorize = async () => "allow",
  approve = async () => "allow",
  start,
  finish,
  perform,
  limits,
  turns,
  policyRevision = async () => "v1",
} = {}) {
  const trace = [],
    receipts = [];
  const journal = {
    durable: true,
    async claim({ key }) {
      return { kind: "owner", ticket: { key, fence: "1" } };
    },
    async start(ticket) {
      trace.push("start");
      const ack = await start?.(ticket);
      trace.push("committed");
      return ack;
    },
    async finish(ticket, r, seal) {
      receipts.push({ r, seal });
      await finish?.(ticket, r);
    },
    async closeFamily() {
      trace.push("closed");
    },
  };
  const tools = [
    {
      ...write,
      perform: async (plan, io) => {
        trace.push("entry");
        return (perform ?? write.perform)(plan, io);
      },
    },
  ];
  const pending = turns ?? [calls(request("a"))];
  const a = createAgent({
    ...route(async () => pending.shift() ?? ok),
    tools,
    authorize,
    approve,
    journal,
    policyRevision,
    limits,
  });
  return { a, trace, receipts };
}
test("no durable journal, no effect tool", () => {
  const a = createAgent({
    ...route(),
    tools: [write],
    authorize: async () => "allow",
    journal: { durable: false },
  });
  assert.equal(a.issues[0].code, "missing_dependency");
});
test("start is a barrier and the very same immutable plan reaches the owner once", async () => {
  const gate = Promise.withResolvers();
  let seen;
  const { a, trace } = scenario({
    start: () => gate.promise,
    approve: async (a) => {
      seen = a.plan;
      return "allow";
    },
    perform: async (p, io) => {
      assert.equal(seen, p);
      assert.ok(Object.isFrozen(p.normalized));
      await io.recheck();
      return write.perform(p);
    },
    turns: [calls(request("a"), request("b"))],
  });
  const h = a.run(input);
  await tick();
  assert.deepEqual(trace, ["start"]);
  gate.resolve();
  assert.equal((await h.result).kind, "done");
  assert.deepEqual(trace, ["start", "committed", "entry"]);
});
test("denial, transient refusal, success and uncertain entry across repeated and changed inputs", async () => {
  for (const changed of [false, true]) {
    for (const mode of [
      "approve",
      "commit",
      "unavailable",
      "throw",
      "bad",
      "lost",
      "finish",
      "ok",
    ]) {
      let first = true;
      const decision = () => {
        if (!first) return "allow";
        first = false;
        return mode === "unavailable" ? "unavailable" : "deny";
      };
      const { trace, a, receipts } = scenario({
        turns: [calls(request("a")), calls(request("b", changed ? 2 : 1))],
        approve: async () => (mode === "approve" ? decision() : "allow"),
        authorize: async (p, c, s) =>
          s === "commit" && ["commit", "unavailable"].includes(mode)
            ? decision()
            : "allow",
        start: async () => {
          if (mode === "lost") throw Error("unknown");
        },
        finish: async () => {
          if (mode === "finish") throw Error("lost");
        },
        perform: async (p) => {
          if (mode === "throw") throw Error("unknown");
          if (mode === "bad") return { kind: "failed" };
          return write.perform(p);
        },
      });
      const r = await a.run(input).result;
      assert.equal(
        r.kind,
        ["throw", "bad", "lost", "finish"].includes(mode) ? "pending" : "done",
        mode,
      );
      const entries = ["approve", "commit", "lost"].includes(mode)
        ? 0
        : mode === "ok" && changed
          ? 2
          : 1;
      assert.equal(trace.filter((x) => x === "entry").length, entries, mode);
      if (["commit", "approve"].includes(mode))
        assert.equal(receipts[0].seal, true);
      if (mode === "unavailable") assert.equal(receipts[0].seal, false);
      if (r.kind === "pending") assert.equal(r.operations[0].status, "unknown");
    }
  }
});
test("cancellation during start, policy change after start and reveal withholding", async () => {
  const gate = Promise.withResolvers();
  const x = scenario({ start: () => gate.promise });
  const h = x.a.run(input);
  await tick();
  h.cancel();
  gate.resolve();
  assert.equal((await h.result).kind, "cancelled");
  assert.ok(!x.trace.includes("entry"));
  let revision = "a";
  const y = scenario({
    policyRevision: async () => revision,
    start: async () => {
      revision = "b";
    },
  });
  await y.a.run(input).result;
  assert.ok(!y.trace.includes("entry"));
  assert.equal(y.receipts[0].r.kind, "failed");
  const z = scenario({
    authorize: async (p, c, s) => (s === "reveal" ? "deny" : "allow"),
  });
  const r = await z.a.run(input).result;
  assert.equal(r.history[2].status, "withheld");
  assert.equal(r.history[2].body, "");
  assert.equal(z.receipts[0].r.kind, "ok");
});
test("timeout after entry freezes the resource across lanes", async () => {
  const x = scenario({
    perform: async () => new Promise(() => {}),
    limits: { toolMs: 35 },
    turns: [calls(request("a")), calls(request("b"))],
  });
  const r = await x.a.run(input).result;
  assert.equal(r.kind, "pending");
  await x.a.run({ ...input, lane: "elsewhere" }).result;
  assert.equal(x.trace.filter((x) => x === "entry").length, 1);
});
test("explicit start rejection closes the family without entering or quarantining an unrelated operation", async () => {
  const s = scenario({
    start: async () => "rejected",
    turns: [calls(request("a"), request("b", 2))],
  });
  const r = await s.a.run(input).result;
  assert.equal(r.kind, "done");
  assert.equal(s.receipts[0].r.kind, "unstarted");
  assert.equal(s.receipts[0].seal, true);
  assert.equal(s.trace.filter((x) => x === "entry").length, 0);
});

test("a delayed parent timer cannot authorize a new start or entry", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  for (const boundary of ["authorize", "start"]) {
    const s = scenario({
      limits: { runMs: 1000, toolMs: 5000 },
      authorize: async (_p, _c, stage) => {
        if (boundary === "authorize" && stage === "commit") now += 1001;
        return "allow";
      },
      start: async () => {
        now += 1001;
      },
    });
    const r = await s.a.run(input).result;
    assert.equal(r.kind, "timeout");
    assert.deepEqual(
      s.trace,
      boundary === "authorize" ? [] : ["start", "committed"],
    );
    assert.equal(s.receipts[0].seal, true);
    if (boundary === "start")
      assert.equal(s.receipts[0].r.noEffectProof, "no-entry");
    await s.a.close();
  }
});
