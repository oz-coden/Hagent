import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { createRuntime, createAgent } from "hargeness";
import { square } from "../apps/local/demo.mjs";
import { input, route, calls, call, ok } from "./fixture.mjs";

test("shared lanes, queue cancellation, shutdown and isolated work", async () => {
  const rt = createRuntime({ slots: 2, queue: 2 });
  const gates = [],
    entered = [];
  const make = () =>
    rt.agent(
      route(async (q) => {
        const gate = Promise.withResolvers();
        entered.push(q.messages.at(-1).content[0].text);
        gates.push(gate);
        await gate.promise;
        return ok;
      }),
    );
  const a = make(),
    b = make();
  const first = a.run({ input: "A", session: "x" }),
    second = b.run({ input: "B", session: "x" }),
    third = b.run({ input: "C", session: "y" });
  await tick();
  assert.deepEqual(entered, ["A", "C"]);
  second.cancel();
  first.cancel();
  third.cancel();
  for (const h of [first, second, third])
    assert.equal((await h.result).kind, "cancelled");
  assert.equal((await a.run(input).result).kind, "failed");
  gates.forEach((g) => g.resolve());
  await tick();
  const next = b.run({ input: "D" });
  await tick();
  assert.equal(entered.at(-1), "D");
  await rt.close();
  assert.equal((await next.result).kind, "cancelled");
  assert.equal((await b.run(input).result).kind, "failed");
  gates.at(-1).resolve();
});
test("mandatory records fail closed and observers never change the terminal result", async () => {
  let requests = 0;
  for (const type of ["started", "terminal", "never"]) {
    const events = [];
    const a = createAgent({
      ...route(async () => {
        requests++;
        return ok;
      }),
      records: {
        async append(e) {
          if (type === e.type) throw new Error("private");
        },
      },
    });
    const h = a.run({
      ...input,
      onEvent: (e) => {
        events.push(e);
        throw Error("ignored");
      },
    });
    h.on(async () => {
      throw Error("ignored");
    });
    const r = await h.result;
    assert.equal(
      r.kind,
      { started: "failed", terminal: "pending", never: "done" }[type],
    );
    assert.equal(events.filter((e) => e.type === "terminal").length, 1);
    assert.ok(!JSON.stringify([events, r]).includes("private"));
    await a.close();
  }
  assert.equal(requests, 2);
});
test("invalid tools are isolated, escaped duplicate keys rejected, batch order and body cap preserved", async () => {
  let invoked = 0,
    step = 0;
  const tools = [
    { ...square, name: "bad", input: { type: "object" } },
    { ...square, name: "same" },
    { ...square, name: "same" },
    null,
    { ...square, name: "read", effect: "read" },
    {
      ...square,
      name: "throws",
      invoke: async () => {
        throw Error("secret");
      },
    },
    {
      ...square,
      invoke: async (x) => {
        invoked++;
        return square.invoke(x);
      },
    },
  ];
  const a = createAgent({
    ...route(async (q) =>
      ++step === 1
        ? calls(
            call("a", "throws"),
            call("b", "square", '{"n":1,"\\u006e":2}'),
            call("c"),
            call("d", "unknown"),
            call("e"),
          )
        : ok,
    ),
    tools,
    limits: { batch: 4, resultUnits: 7 },
  });
  assert.deepEqual(
    a.issues.map((x) => x.code),
    ["invalid", "duplicate", "duplicate", "invalid", "missing_dependency"],
  );
  assert.equal(
    (await a.run({ ...input, choice: { name: "bad" } }).result).kind,
    "failed",
  );
  const r = await a.run(input).result;
  assert.equal(r.kind, "done");
  assert.equal(invoked, 1);
  const rows = r.history.filter((x) => x.role === "tool");
  assert.deepEqual(
    rows.map((x) => x.id),
    ["a", "b", "c", "d", "e"],
  );
  assert.deepEqual(
    rows.map((x) => x.status),
    ["failed", "unstarted", "ok", "unstarted", "unstarted"],
  );
  assert.ok(rows.reduce((n, x) => n + x.body.length, 0) <= 7);
  assert.equal(rows[2].body, '{"n":4}');
});
test("actual serialized budget controls the next offer, malformed envelopes never enter tools", async () => {
  const offered = [];
  let n = 0;
  const big = {
    ...square,
    output: {
      type: "object",
      additionalProperties: false,
      properties: { text: { type: "string" } },
    },
    invoke: async () => {
      n++;
      return { value: { text: '😀"\\'.repeat(200) } };
    },
  };
  const a = createAgent({
    ...route(async (q) => {
      offered.push(q.tools.length);
      return offered.length === 1 ? calls(call("1")) : ok;
    }),
    tools: [big],
    limits: { resultUnits: 18 },
  });
  const r = await a.run(input).result;
  assert.equal(r.history[2].body, '{"truncated":true}');
  assert.deepEqual(offered, [1, 0]);
  for (const reply of [
    calls(call("1"), call("1")),
    { ...calls(call("x")), finish: "length" },
    { ...ok, content: [] },
  ]) {
    const b = createAgent({ ...route(async () => reply), tools: [big] });
    assert.equal((await b.run(input).result).kind, "failed");
  }
  assert.equal(n, 1);
});
test("deadlines, ephemeral input, rate cooldown and retention precede submission", async () => {
  let count = 0;
  const rt = createRuntime();
  const primary = route(async () => {
    count++;
    return { kind: "error", code: "rate", evidence: { charge: "possible" } };
  });
  const b = rt.agent({
    ...primary,
    fallback: [route(async () => ok, "backup")],
    prepare: async () => {
      throw Error();
    },
  });
  const r = await b.run({ ...input, ephemeral: true, history: [{}] }).result;
  assert.deepEqual(r.history, []);
  assert.equal(
    (await b.run({ ...input, ephemeral: true }).result).kind,
    "done",
  );
  assert.equal(count, 1);
  assert.equal(
    (await b.run({ ...input, deadlineMs: Date.now() - 1 }).result).kind,
    "timeout",
  );
  const a = createAgent({ ...primary, retention: ["zdr"] });
  assert.equal((await a.run(input).result).code, "unsupported");
  assert.equal(count, 1);
  assert.throws(() => createAgent({ ...primary, limits: { rounds: NaN } }));
  await rt.close();
});

test("dispatch rechecks the wait deadline before resetting the run clock", async (t) => {
  let now = 0,
    sent = 0;
  t.mock.method(performance, "now", () => now);
  const gate = Promise.withResolvers();
  const a = createAgent(
    route(async () => {
      sent++;
      await gate.promise;
      return ok;
    }),
  );
  const first = a.run({ ...input, session: "serial" });
  const second = a.run({
    ...input,
    session: "serial",
    waitUntilMs: Date.now() + 1000,
  });
  await tick();
  now += 1001;
  gate.resolve();
  assert.equal((await first.result).kind, "done");
  assert.equal((await second.result).kind, "timeout");
  assert.equal(sent, 1);
  await a.close();
});

test("unsettled calls consume their worker capacity across turns", async () => {
  const gate = Promise.withResolvers();
  let entries = 0;
  const offered = [];
  const a = createAgent({
    ...route(async (q) => {
      offered.push(q.tools.length);
      return offered.length === 1 ? calls(call("a"), call("b"), call("c")) : ok;
    }),
    tools: [
      {
        ...square,
        async invoke(x) {
          entries++;
          await gate.promise;
          return { value: x };
        },
      },
    ],
    limits: { parallel: 1, toolMs: 50 },
  });
  try {
    const r = await a.run(input).result;
    assert.equal(entries, 1);
    assert.deepEqual(offered, [1, 0]);
    assert.equal(r.kind, "done");
    assert.deepEqual(
      r.history.filter((m) => m.role === "tool").map((m) => m.id),
      ["a", "b", "c"],
    );
  } finally {
    gate.resolve();
    await a.close();
  }
});

test("missing and unreadable tool definitions are isolated during duplicate detection", async () => {
  const a = createAgent({
    ...route(async (q) => (q.messages.length === 1 ? calls(call("a")) : ok)),
    tools: [
      null,
      null,
      undefined,
      {
        get name() {
          throw Error("unreadable");
        },
      },
      square,
    ],
  });
  assert.deepEqual(
    a.issues,
    [0, 1, 2, 3].map((index) => ({ index, code: "invalid" })),
  );
  const r = await a.run(input).result;
  assert.equal(r.kind, "done");
  assert.equal(r.history[2].body, '{"n":4}');
  await a.close();
});
