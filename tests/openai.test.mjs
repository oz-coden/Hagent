import test from "node:test";
import assert from "node:assert/strict";
import { createAgent } from "hargeness";
import { openAI } from "@hargeness/provider-openai";
import { square } from "../apps/local/demo.mjs";
import { input } from "./fixture.mjs";

const model = "gpt-4.1";
const fn = {
  type: "function_call",
  id: "item",
  call_id: "operation",
  name: "square",
  arguments: '{"n":3}',
  status: "completed",
};
const reasoning = {
  type: "reasoning",
  id: "hidden",
  encrypted_content: "opaque-private",
  summary: [],
};
const message = {
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "答えは9" }],
};
const response = (id, output) => ({
  id,
  model,
  output,
  status: "completed",
  usage: {
    input_tokens: 5,
    output_tokens: 3,
    input_tokens_details: { cached_tokens: 0 },
  },
});
const chat = (id, delta, finish_reason = null) => ({
  id,
  model,
  choices: [{ index: 0, delta, finish_reason }],
});
function sse(...objects) {
  const bytes = new TextEncoder().encode(
    objects
      .map(
        (x) => "data: " + (x === "[DONE]" ? x : JSON.stringify(x)) + "\r\n\r\n",
      )
      .join(""),
  );
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7)
          controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    }),
  );
}
function setup(t, api, replies) {
  const sent = [],
    seen = [],
    text = [];
  let invoked = 0;
  t.mock.method(globalThis, "fetch", async (url, o) => {
    sent.push({ url, body: JSON.parse(o.body), redirect: o.redirect });
    return replies.shift();
  });
  const a = createAgent({
    provider: openAI({ api, apiKey: "offline" }),
    model,
    retention: ["no-store"],
    tools: [
      {
        ...square,
        async invoke(x) {
          invoked++;
          return square.invoke(x);
        },
      },
    ],
    records: {
      async append() {},
      async usage(run, id, label, e) {
        seen.push(e);
      },
    },
  });
  const run = async (stream = true) =>
    a.run({ ...input, ...(stream && { onText: (s) => text.push(s) }) }).result;
  return { run, sent, seen, text, count: () => invoked };
}
test("Responses keeps private items on the same prefix, uses call_id and no remote storage", async (t) => {
  const x = setup(t, "responses", [
    Response.json(response("r1", [reasoning, fn])),
    Response.json(response("r2", [message])),
    Response.json(response("r3", [message])),
  ]);
  const r = await x.run(false);
  assert.equal(r.kind, "done");
  assert.equal(r.text, "答えは9");
  assert.equal(x.count(), 1);
  assert.ok(!JSON.stringify(r).includes("opaque-private"));
  assert.equal(r.attempts[0].evidence.usage.cached, 0);
  assert.equal(r.attempts[0].evidence.usage.reasoning, null);
  assert.equal(x.sent[1].body.input.at(-1).call_id, "operation");
  assert.deepEqual(x.sent[1].body.input.slice(1, 3), [reasoning, fn]);
  await x.run(false);
  assert.equal(x.sent[2].body.input.length, 1);
  assert.ok(
    x.sent.every((s) => s.body.store === false && s.redirect === "error"),
  );
});
test("Responses stream completes on the canonical event and preserves usage", async (t) => {
  const event = (response) => ({ type: "response.completed", response });
  const x = setup(t, "responses", [
    sse(event(response("r1", [fn]))),
    sse(
      { type: "response.output_text.delta", delta: "答えは9" },
      event(response("r2", [message])),
    ),
  ]);
  const r = await x.run();
  assert.equal(r.kind, "done");
  assert.equal(x.count(), 1);
  assert.deepEqual(x.text, ["答えは9"]);
  assert.equal(r.attempts[1].evidence.usage.input, 5);
});
const first = chat("c1", {
  role: "assistant",
  tool_calls: [
    {
      index: 0,
      id: "call",
      type: "function",
      function: { name: "square", arguments: '{"n":' },
    },
  ],
});
const second = chat(
  "c1",
  { tool_calls: [{ index: 0, function: { arguments: "3}" } }] },
  "tool_calls",
);
test("Chat assembles indexed calls, UTF-8 and trailing counters", async (t) => {
  const x = setup(t, "chat", [
    sse(first, second, "[DONE]"),
    sse(
      chat("c2", { role: "assistant", content: "答えは9" }, "stop"),
      {
        id: "c2",
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 0 },
      },
      "[DONE]",
    ),
  ]);
  const r = await x.run();
  assert.equal(r.kind, "done");
  assert.equal(x.count(), 1);
  assert.deepEqual(x.text, ["答えは9"]);
  assert.equal(x.sent[1].body.messages.at(-1).tool_call_id, "call");
  assert.equal(r.attempts[1].evidence.usage.output, 0);
});
for (const api of ["responses", "chat"])
  test(
    api + " drops interrupted calls but retains generation evidence",
    async (t) => {
      const x = setup(t, api, [
        api === "chat"
          ? sse(first, second)
          : sse(
              { type: "response.created", response: { id: "r1" } },
              { type: "response.output_item.done", item: fn },
            ),
      ]);
      const r = await x.run();
      assert.equal(r.kind, "failed");
      assert.equal(x.count(), 0);
      assert.equal(
        r.attempts[0].evidence.generation,
        api === "chat" ? "c1" : "r1",
      );
      assert.equal(x.sent.length, 1);
    },
  );
test("conflicting generation IDs require reconciliation", async (t) => {
  const x = setup(t, "chat", [sse(first, { ...second, id: "c2" }, "[DONE]")]);
  const r = await x.run();
  assert.equal(r.kind, "pending");
  assert.equal(x.count(), 0);
  assert.equal(r.attempts[0].evidence.conflict, "c2");
});
test("OpenAI rejects unsupported retention before transport", async (t) => {
  const f = t.mock.method(globalThis, "fetch", async () => {
    throw Error();
  });
  const a = createAgent({
    model,
    provider: openAI({ apiKey: "offline" }),
    retention: ["zdr"],
  });
  assert.equal((await a.run(input).result).code, "unsupported");
  assert.equal(f.mock.callCount(), 0);
});

test("Responses preserves failure evidence without mixing generation IDs", async (t) => {
  const failed = (id, output_tokens = 0) => ({
    type: "response.failed",
    response: {
      id,
      model,
      status: "failed",
      error: { code: "server_error" },
      usage: { input_tokens: 11, output_tokens },
    },
  });
  const created = { type: "response.created", response: { id: "one", model } };
  const x = setup(t, "responses", [
    sse(failed("one")),
    sse(created, failed("one", -1)),
    sse(created, failed("two")),
  ]);
  for (const output of [0, null]) {
    const r = await x.run();
    assert.equal(r.kind, "failed");
    const e = r.attempts[0].evidence;
    assert.equal(e.generation, "one");
    assert.equal(e.usage.input, 11);
    assert.equal(e.usage.output, output);
    assert.deepEqual(x.seen.at(-1), e);
  }
  const conflict = await x.run();
  assert.equal(conflict.kind, "pending");
  const e = conflict.attempts[0].evidence;
  assert.equal(e.generation, "one");
  assert.equal(e.conflict, "two");
  assert.equal(e.usage, undefined);
  assert.equal(x.count(), 0);
});

test("direct OpenAI requests require a run ID before transport", async (t) => {
  const fetcher = t.mock.method(globalThis, "fetch", async () =>
    Response.json(response("r1", [fn])),
  );
  const p = openAI({ apiKey: "offline" });
  const q = {
    model,
    attempt: "t",
    instructions: "",
    messages: [{ role: "user", content: [{ kind: "text", text: "a" }] }],
    tools: [square],
    choice: "auto",
    retention: [],
    maxOutput: 512,
    stream: false,
  };
  const io = {
    signal: new AbortController().signal,
    observe: async () => {},
    delta() {},
  };
  assert.equal((await p.request(q, io)).kind, "error");
  const first = await p.request({ ...q, run: "one" }, io);
  assert.ok(first.next);
  const messages = [
    ...q.messages,
    { role: "assistant", content: first.content, calls: first.calls },
    { role: "tool", id: fn.call_id, status: "ok", body: "{}" },
  ];
  for (const run of [undefined, " ", "two"]) {
    assert.equal(
      (await p.request({ ...q, messages, run, prior: first.next }, io)).kind,
      "error",
    );
  }
  assert.equal(fetcher.mock.callCount(), 1);
  p.dispose(first.next);
});
