import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { invokeTool, tryInvokeTool } from "@hagent/core";
import { toolControl } from "@hagent/tool-control";
import { programs } from "@hagent/sandbox";
import * as delivery from "@hagent/delivery";
import * as limits from "@hagent/limits";

function action(execute) {
  return {
    name: "send",
    description: "Synthetic action",
    parameters: { type: "object" },
    sideEffect: "non-idempotent",
    execute,
  };
}
function program(method, args) {
  return programs({
    async execute({ program }) {
      return { value: await program.call(method, args), logs: [] };
    },
  });
}
const source = { code: "test" };

test("pre-dispatch failures release resources, uncertain effects remain blocked", async () => {
  const policy = toolControl({
    namespace: "test",
    defaults: { resource: "channel", wait: "reject" },
  });
  let calls = 0;
  const tool = action(() => ++calls);
  for (const mode of ["error", "abort", "deny"]) {
    let checks = 0;
    const ac = new AbortController();
    const pending = tryInvokeTool(
      tool,
      {},
      {
        ...policy,
        signal: ac.signal,
        authorize() {
          if (++checks === 1) return true;
          if (mode === "error") throw Error("private details");
          if (mode === "abort") ac.abort();
          return mode !== "deny";
        },
      },
    );
    if (mode === "abort") await assert.rejects(pending, { name: "AbortError" });
    else {
      const result = await pending;
      assert.equal(result.error.outcome, "not-executed");
      assert.doesNotMatch(result.error.message, /private/);
    }
    assert.equal(checks, 2);
    assert.deepEqual(await policy.inspect(), []);
    assert.equal(calls, 0);
  }
  assert.equal(await invokeTool(tool, {}, policy), 1);
  await assert.rejects(
    invokeTool(
      action(() => {
        throw Error("lost reply");
      }),
      {},
      policy,
    ),
  );
  assert.equal(
    (await tryInvokeTool(tool, {}, policy)).error.code,
    "OUTCOME_UNKNOWN",
  );
  assert.equal(calls, 1);
});

test("direct and Program calls share control, metering and fresh authorization", async () => {
  let calls = 0,
    allowed = true,
    checks = 0;
  const tool = action(() => ++calls);
  const measures = [];
  const options = {
    ...toolControl({
      namespace: "host",
      operationId: "job-1",
      defaults: { deduplicate: "operation" },
      onReserved() {
        allowed = false;
      },
    }),
    tools: [tool],
    onMeasure: (event) => measures.push(event),
    authorize({ method }) {
      assert.equal(method, "actions.call");
      checks++;
      return allowed;
    },
  };
  const host = program("tools.call", ["send", {}]);
  await assert.rejects(
    host.run(source, options),
    (e) => e.failure?.code === "DENIED",
  );
  assert.equal(checks, 2);
  assert.equal(calls, 0);
  assert.equal((await options.inspect())[0].state, "not-executed");
  allowed = true;
  options.authorize = () => true;
  assert.equal((await host.run(source, options)).value, 1);
  assert.equal(measures.length, 1);
  const duplicate = (e) => e.failure?.code === "DUPLICATE";
  await assert.rejects(
    program("actions.call", ["send", {}]).run(source, options),
    duplicate,
  );
  await assert.rejects(
    invokeTool(tool, {}, { control: options.control }),
    duplicate,
  );
  assert.equal(calls, 1);
});

test("notification code point limit is independent of the JSON byte ceiling", async () => {
  const sent = [];
  const send = (text, options) =>
    program("notify", [text]).run(source, {
      notify: (v) => sent.push(v),
      ...options,
    });
  await send("😀".repeat(1900));
  await send("あ".repeat(2000), { maxNotificationCharacters: 2000 });
  await assert.rejects(
    send("😀a", { maxNotificationCharacters: 1 }),
    (e) => e.failure?.code === "NOTIFICATION_LIMIT",
  );
  await assert.rejects(
    send("あ".repeat(8000), { maxNotificationCharacters: 9000 }),
    (e) => e.failure?.code === "INVALID_DATA",
  );
  await assert.rejects(
    send("a", { maxNotificationCharacters: -1 }),
    RangeError,
  );
  assert.equal(sent.length, 2);
});

test("unchanged SQLite inspections do not rewrite empty or populated state", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const queue = delivery.delivery({
      store: delivery.sqliteStore(db),
      adapters: {},
      authorize: () => false,
    });
    const budget = limits.limits({ store: limits.sqliteStore(db) });
    const changes = () => db.prepare("SELECT total_changes() AS n").get().n;
    for (const n of [0, 2]) {
      for (let i = 0; i < 10; i++) {
        queue.list();
        budget.inspect();
      }
      assert.equal(changes(), n);
      queue.pause();
      budget.pause();
    }
    assert.equal(changes(), 2);
  } finally {
    db.close();
  }
});
