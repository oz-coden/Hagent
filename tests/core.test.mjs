import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "@hargeness/core";
import { cli } from "@hargeness/interface-cli";

const call = { id: "1", name: "double", args: { n: 3 } };
const tool = {
  name: call.name,
  description: "double",
  parameters: {
    type: "object",
    properties: { n: { type: "integer" } },
    required: ["n"],
    additionalProperties: false,
  },
  execute({ n }) {
    return String(n * 2);
  },
};
function options(generate) {
  return {
    provider: { capabilities: { tools: true, streaming: false }, generate },
    model: "fake",
    tools: [tool],
    maxTurns: 3,
  };
}
test("direct use, trusted host policy, history, receipts and external tool", async () => {
  const history = [
    { role: "user", text: "prior" },
    { role: "assistant", text: "ok" },
  ];
  const events = [];
  const config = options(async (r) => {
    assert.equal(r.model, "fake");
    assert.equal(r.system, "custom");
    assert.equal(r.tools[0].execute, undefined);
    const last = r.messages.at(-1);
    if (last.role === "tool") return { text: last.text };
    assert.deepEqual(r.messages.slice(0, 2), history);
    r.onUsage({ inputTokens: 0 });
    return { text: "start", calls: [call] };
  });
  const result = await run("double", {
    ...config,
    system: "custom",
    history,
    onEvent: (e) => events.push(e.type),
    authorize: (c) => c.args.n === 3,
  });
  assert.equal(result.status, "completed");
  assert.equal(result.text, "6");
  assert.equal(result.turns, 2);
  assert.equal(result.calls, 1);
  assert.deepEqual(result.usage, [{ inputTokens: 0 }, undefined]);
  assert.equal(history.length, 2);
  assert.deepEqual(events, [
    "request",
    "usage",
    "text",
    "tool-start",
    "tool-end",
    "request",
    "text",
    "end",
  ]);
  const next = await run("again", {
    ...options(async () => ({ text: "done" })),
    history: result.messages,
  });
  assert.equal(next.calls, 0);
});
test("refuse an invalid batch before any side effect", async () => {
  let starts = 0;
  const tools = [
    {
      ...tool,
      execute() {
        starts++;
        return "no";
      },
    },
  ];
  for (const bad of [
    call,
    { ...call, id: "2", name: "unknown" },
    { ...call, id: "2", args: { n: "3" } },
  ]) {
    const r = await run("test", {
      ...options(async () => ({ text: "", calls: [call, bad] })),
      tools,
    });
    assert.equal(r.status, "failed");
  }
  const config = {
    ...options(async () => ({ text: "", calls: [call] })),
    tools,
  };
  for (const changes of [
    { authorize: () => false },
    { tools: [tool, tool] },
    { maxCalls: -1 },
  ]) {
    assert.equal(
      (await run("test", { ...config, ...changes })).status,
      "failed",
    );
  }
  for (const changes of [{ maxTurns: 0 }, { maxCalls: 0 }])
    assert.equal(
      (await run("test", { ...config, ...changes })).status,
      "limited",
    );
  assert.equal(starts, 0);
});
test("stop on turn limit, provider failure or cancellation without automatic replay", async () => {
  const config = options(async () => ({ text: "", calls: [call] }));
  const limited = await run("test", { ...config, maxTurns: 1 });
  assert.equal(limited.status, "limited");
  assert.equal(limited.calls, 1);
  const failure = await run(
    "fail",
    options(async (r) => {
      r.onUsage({ totalTokens: 9 });
      throw new Error("interrupted");
    }),
  );
  assert.equal(failure.status, "failed");
  assert.equal(failure.usage[0].totalTokens, 9);
  assert.equal(failure.turns, 1);
  const control = new AbortController();
  const cancelled = await run("stop", {
    ...config,
    signal: control.signal,
    authorize: async () => {
      control.abort();
      return true;
    },
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.calls, 0);
  assert.equal(
    (await run("stop", { ...config, signal: control.signal })).turns,
    0,
  );
});
test("CLI accepts a third-party provider without tools and restores SIGINT handlers", async () => {
  const before = process.listenerCount("SIGINT");
  let text = "";
  const result = await cli(
    "input",
    {
      model: "a",
      provider: {
        capabilities: { tools: false, streaming: false },
        async generate() {
          return { text: "ok\x1b[31m" };
        },
      },
    },
    {
      output: (s) => {
        text += s;
      },
    },
  );
  assert.equal(result.status, "completed");
  assert.equal(text, "ok[31m\n");
  assert.equal(process.listenerCount("SIGINT"), before);
});

test("third-party schemas validate formats and overlapping properties before execution", async () => {
  const args = {
    date: "2024-02-29",
    at: "2024-02-29T10:00:00Z",
    email: "a@example.com",
    uri: "https://example.com",
  };
  const parameters = {
    type: "object",
    required: Object.keys(args),
    properties: {
      date: { type: "string", format: "date" },
      at: { type: "string", format: "date-time" },
      email: { type: "string", format: "email" },
      uri: { type: "string", format: "uri" },
    },
    patternProperties: { "^uri$": { pattern: "^https:" } },
  };
  for (const change of [
    {},
    { date: "2023-02-29" },
    { at: "yesterday" },
    { email: "invalid" },
    { uri: "https:bad space" },
    { uri: "http://example.com" },
  ]) {
    const result = await run("test", {
      ...options(async ({ messages }) =>
        messages.at(-1).role === "tool"
          ? { text: "done" }
          : { text: "", calls: [{ ...call, args: { ...args, ...change } }] },
      ),
      tools: [{ ...tool, parameters, execute: () => "ok" }],
    });
    const valid = !Object.keys(change).length;
    assert.equal(
      result.status,
      valid ? "completed" : "failed",
      result.error?.stack,
    );
    assert.equal(result.calls, valid ? 1 : 0);
    if (!valid) assert.match(result.error.message, /Invalid arguments/);
  }
  const unsupported = await run("test", {
    ...options(async () => ({ text: "unexpected" })),
    tools: [
      {
        ...tool,
        parameters: {
          type: "object",
          properties: { at: { type: "string", format: "unknown-format" } },
        },
      },
    ],
  });
  assert.equal(unsupported.status, "failed");
  assert.equal(unsupported.turns, 0);
  assert.match(unsupported.error.message, /unknown format/i);
});
