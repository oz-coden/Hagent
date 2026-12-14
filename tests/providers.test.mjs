import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "@hargeness/core";
import { openai } from "@hargeness/provider-openai";
import { openrouter } from "@hargeness/provider-openrouter";
import { gemini } from "@hargeness/provider-gemini";

function response(...frames) {
  const source =
    ": keep-alive\r\n\r\n" +
    frames
      .map(
        (f) =>
          "data: " +
          (typeof f === "string" ? f : JSON.stringify(f)) +
          "\r\n\r\n",
      )
      .join("");
  const bytes = new TextEncoder().encode(source);
  let i = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (i >= bytes.length) controller.close();
        else controller.enqueue(bytes.slice(i, (i += 7)));
      },
    }),
    { headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}
const echo = {
  name: "echo",
  description: "echo",
  parameters: {
    type: "object",
    properties: { v: { type: "string" } },
    required: ["v"],
  },
  execute: ({ v }) => v,
};
const frame = (delta, finish_reason = null) => ({
  choices: [{ index: 0, delta, finish_reason }],
});
const fragment = (index, args, id) => ({
  index,
  id,
  type: "function",
  function: { name: id ? "echo" : undefined, arguments: args },
});
const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };

for (const make of [openai, openrouter]) {
  test(
    make.name +
      " handles interleaved calls, SSE framing, history and terminal usage",
    async () => {
      const router = make === openrouter;
      const detail = { type: "reasoning.encrypted", data: "opaque", index: 0 };
      const requests = [],
        deltas = [];
      const provider = make({
        apiKey: "fake",
        fetch: async (url, init) => {
          assert.equal(
            url,
            router
              ? "https://openrouter.ai/api/v1/chat/completions"
              : "https://api.openai.com/v1/chat/completions",
          );
          assert.equal(init.headers.authorization, "Bearer fake");
          assert.equal(init.redirect, "error");
          const req = JSON.parse(init.body);
          requests.push(req);
          assert.equal(req.stream, true);
          assert.equal(
            req.stream_options?.include_usage,
            router ? undefined : true,
          );
          assert.equal(req.tools[0].function.name, "echo");
          assert.equal(req.messages[0].role, "system");
          const finish = (reason) => ({
            ...(router ? frame({ content: "" }, reason) : { choices: [] }),
            usage,
          });
          if (requests.length === 1)
            return response(
              frame({
                role: "assistant",
                content: "作業",
                reasoning_details: [detail],
              }),
              frame({
                tool_calls: [
                  fragment(1, '{"v":"', "b"),
                  fragment(0, '{"v":"', "a"),
                ],
              }),
              frame({ tool_calls: [fragment(0, '一"}'), fragment(1, '二"}')] }),
              frame({}, "tool_calls"),
              finish("tool_calls"),
              "[DONE]",
            );
          assert.equal(
            req.messages[2].tool_calls[0].function.arguments,
            '{"v":"一"}',
          );
          assert.deepEqual(
            req.messages[2].reasoning_details,
            router ? [detail] : undefined,
          );
          assert.deepEqual(req.messages.slice(-2), [
            { role: "tool", tool_call_id: "a", content: "一" },
            { role: "tool", tool_call_id: "b", content: "二" },
          ]);
          return response(
            frame({ content: "完" }),
            frame({ content: "了" }, "stop"),
            finish("stop"),
            "[DONE]",
          );
        },
      });
      const r = await run("依頼", {
        provider,
        model: "test",
        system: "instructions",
        tools: [echo],
        maxTurns: 2,
        onEvent: (e) => {
          if (e.type === "text") deltas.push(e.delta);
        },
      });
      assert.equal(r.status, "completed", r.error?.stack);
      assert.deepEqual(deltas, ["作業", "完", "了"]);
      assert.equal(r.text, "完了");
      assert.deepEqual(
        r.usage.map((u) => u.totalTokens),
        [12, 12],
      );
      assert.equal(r.calls, 2);
    },
  );
}
test("Gemini preserves signed parts, groups results and echoes only server IDs", async () => {
  const parts = [
    { thought: true, text: "hidden" },
    {
      functionCall: { name: "echo", id: "x", args: { v: "あ" } },
      thoughtSignature: "AA==",
    },
    { functionCall: { name: "echo", args: { v: "い" } } },
    { text: "", thoughtSignature: "AQ==" },
  ];
  let count = 0;
  const provider = gemini({
    apiKey: "fake",
    fetch: async (url, init) => {
      assert.equal(
        url,
        "https://generativelanguage.googleapis.com/v1beta/models/fake:streamGenerateContent?alt=sse",
      );
      assert.equal(init.headers["x-goog-api-key"], "fake");
      const req = JSON.parse(init.body);
      assert.equal(req.systemInstruction.parts[0].text, "sys");
      assert.deepEqual(
        req.tools[0].functionDeclarations[0].parametersJsonSchema,
        echo.parameters,
      );
      if (!count++)
        return response(
          { candidates: [{ content: { parts: parts.slice(0, 2) } }] },
          {
            candidates: [
              { content: { parts: parts.slice(2) }, finishReason: "STOP" },
            ],
          },
        );
      assert.deepEqual(req.contents[1], { role: "model", parts });
      assert.deepEqual(req.contents[2], {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "x",
              name: "echo",
              response: { output: "あ" },
            },
          },
          { functionResponse: { name: "echo", response: { output: "い" } } },
        ],
      });
      return response({
        candidates: [
          {
            index: 0,
            content: { parts: [{ text: "回答" }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 8,
          candidatesTokenCount: 1,
          totalTokenCount: 12,
        },
      });
    },
  });
  const r = await run("依頼", {
    provider,
    model: "models/fake",
    system: "sys",
    tools: [echo],
    maxTurns: 2,
  });
  assert.equal(r.status, "completed", r.error?.stack);
  assert.equal(r.text, "回答");
  assert.equal(r.messages[1].text, "");
  assert.equal(r.calls, 2);
  assert.equal(r.usage[0], undefined);
  assert.equal(r.usage[1].inputTokens, 8);
  assert.equal(r.usage[1].totalTokens, 12);
});
test("no execution across malformed, failed or incomplete responses", async () => {
  const delta = { tool_calls: [fragment(0, '{"v":"yes"}', "x")] };
  const valid = frame(delta, "tool_calls");
  const fn = { functionCall: { name: "echo", args: { v: "yes" } } };
  for (const [make, reply] of [
    [openai, response(valid)],
    [openai, response(valid, { error: { message: "fake-key" } }, "[DONE]")],
    [openai, response(frame(delta, "length"), "[DONE]")],
    [
      openai,
      response(
        frame({ tool_calls: [fragment(0, "{", "x")] }, "tool_calls"),
        "[DONE]",
      ),
    ],
    [openrouter, response(frame(delta), "[DONE]")],
    [openrouter, response(valid, frame({ content: "more" }), "[DONE]")],
    [gemini, response({ candidates: [{ content: { parts: [fn] } }] })],
    [
      gemini,
      response({
        candidates: [{ content: { parts: [fn] }, finishReason: "SAFETY" }],
      }),
    ],
    [gemini, new Response("fake-key", { status: 429 })],
  ]) {
    let starts = 0;
    const provider = make({ apiKey: "fake-key", fetch: async () => reply });
    const result = await run("test", {
      provider,
      model: "test",
      tools: [
        {
          ...echo,
          execute() {
            starts++;
            return "";
          },
        },
      ],
      maxTurns: 1,
    });
    assert.equal(result.status, "failed");
    assert.doesNotMatch(result.error.message, /fake-key/);
    assert.equal(starts, 0);
  }
});

test("cancelling a stream keeps reported usage and never executes later calls", async () => {
  const controller = new AbortController();
  const provider = openai({
    apiKey: "fake",
    fetch: async (_, init) => {
      assert.equal(init.signal, controller.signal);
      return response(
        { ...frame({ content: "partial" }), usage },
        frame({ tool_calls: [fragment(0, '{"v":"late"}', "a")] }, "tool_calls"),
        "[DONE]",
      );
    },
  });
  const result = await run("test", {
    provider,
    model: "fake",
    tools: [echo],
    signal: controller.signal,
    onEvent: (e) => {
      if (e.type === "text") controller.abort();
    },
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.usage[0].totalTokens, 12);
  assert.equal(result.calls, 0);
});
