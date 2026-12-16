import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "@hargeness/core";
import { openai, openaiResponses } from "@hargeness/provider-openai";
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

const outputMessage = (text) => ({
  type: "message",
  role: "assistant",
  status: "completed",
  phase: "final_answer",
  content: [{ type: "output_text", text, annotations: [] }],
});
const responseCall = (id, v) => ({
  type: "function_call",
  name: "echo",
  id: "fc_" + id,
  call_id: id,
  arguments: JSON.stringify({ v }),
  status: "completed",
});
const completed = (output) => ({
  type: "response.completed",
  response: {
    status: "completed",
    output,
    usage: {
      input_tokens: 10,
      output_tokens: 4,
      total_tokens: 14,
      output_tokens_details: { reasoning_tokens: 2 },
    },
  },
});
const deltaText = (delta) => ({ type: "response.output_text.delta", delta });

test("Responses streams text, uses final calls and replays ordered stateless history across runs", async () => {
  const output = [
    { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" },
    { ...outputMessage("準備"), phase: "commentary" },
    responseCall("a", "一"),
    responseCall("b", "二"),
  ];
  const answer = outputMessage("完了");
  const requests = [],
    deltas = [];
  const provider = openaiResponses({
    apiKey: "fake",
    fetch: async (url, init) => {
      assert.equal(url, "https://api.openai.com/v1/responses");
      assert.equal(init.headers.authorization, "Bearer fake");
      const req = JSON.parse(init.body);
      requests.push(req);
      assert.equal(req.stream, true);
      assert.equal(req.store, false);
      assert.deepEqual(req.include, ["reasoning.encrypted_content"]);
      assert.equal(req.previous_response_id, undefined);
      assert.equal(req.instructions, "sys");
      assert.equal(req.model, "test");
      assert.deepEqual(req.tools, [
        {
          type: "function",
          name: "echo",
          description: "echo",
          parameters: echo.parameters,
          strict: false,
        },
      ]);
      if (requests.length === 1)
        return response(
          { type: "response.created", response: { status: "in_progress" } },
          deltaText("準備"),
          {
            type: "response.function_call_arguments.delta",
            delta: '{"v":',
            item_id: "fc_a",
          },
          {
            type: "response.output_item.done",
            item: output[2],
            output_index: 2,
          },
          completed(output),
        );
      if (requests.length === 2)
        return response(deltaText("完"), deltaText("了"), completed([answer]));
      return response(completed([outputMessage("続き")]));
    },
  });
  const config = {
    provider,
    model: "test",
    system: "sys",
    tools: [echo],
    maxTurns: 2,
    onEvent: (e) => {
      if (e.type === "text") deltas.push(e.delta);
    },
  };
  const first = await run("開始", config);
  assert.equal(first.status, "completed", first.error?.stack);
  assert.equal(first.text, "完了");
  assert.deepEqual(deltas, ["準備", "完", "了"]);
  assert.equal(first.calls, 2);
  assert.deepEqual(
    first.usage.map((u) => [
      u.inputTokens,
      u.outputTokens,
      u.totalTokens,
      u.raw.output_tokens_details.reasoning_tokens,
    ]),
    [
      [10, 4, 14, 2],
      [10, 4, 14, 2],
    ],
  );
  const input = [
    { role: "user", content: "開始" },
    ...output,
    { type: "function_call_output", call_id: "a", output: "一" },
    { type: "function_call_output", call_id: "b", output: "二" },
  ];
  assert.deepEqual(requests[1].input, input);
  const next = await run("次", {
    ...config,
    history: JSON.parse(JSON.stringify(first.messages)),
  });
  assert.equal(next.text, "続き");
  assert.equal(next.calls, 0);
  assert.deepEqual(requests[2].input, [
    ...input,
    answer,
    { role: "user", content: "次" },
  ]);
});

test("Responses never executes provisional, incomplete or malformed calls", async () => {
  const call = responseCall("a", "one");
  const done = {
    type: "response.output_item.done",
    item: call,
    output_index: 0,
  };
  for (const end of [
    [],
    ["[DONE]"],
    [{ type: "error", message: "fake-key" }],
    ...["failed", "incomplete", "cancelled"].map((status) => [
      {
        type: "response." + status,
        response: { status, usage: { total_tokens: 7 }, output: [call] },
      },
    ]),
    [
      {
        type: "response.completed",
        response: { status: "incomplete", output: [call] },
      },
    ],
    [completed([call, { ...responseCall("b", "two"), status: "in_progress" }])],
    [completed([call, { ...responseCall("b", "two"), arguments: "{" }])],
    [completed([{ ...call, call_id: undefined }])],
  ]) {
    const provider = openaiResponses({
      apiKey: "fake-key",
      fetch: async () => response(done, ...end),
    });
    const r = await run("test", {
      provider,
      model: "test",
      tools: [echo],
      maxTurns: 1,
    });
    assert.equal(r.status, "failed");
    assert.equal(r.calls, 0);
    assert.doesNotMatch(r.error.message, /fake-key/);
    if (end[0]?.response?.usage)
      assert.equal(r.usage[0].totalTokens, end[0].response.usage.total_tokens);
  }
});

test("Responses accepts text-only refusals and propagates stream cancellation", async () => {
  const provider = openaiResponses({
    apiKey: "fake",
    fetch: async (_, init) => {
      assert.equal(JSON.parse(init.body).tools, undefined);
      return response(
        { type: "response.refusal.delta", delta: "拒否" },
        completed([
          {
            type: "message",
            role: "assistant",
            content: [{ type: "refusal", refusal: "拒否" }],
          },
        ]),
      );
    },
  });
  const r = await run("test", { provider, model: "test" });
  assert.equal(r.text, "拒否");
  const control = new AbortController();
  const cancelled = await run("test", {
    provider: openaiResponses({
      apiKey: "fake",
      fetch: async (_, init) => {
        assert.equal(init.signal, control.signal);
        return response(
          deltaText("開始"),
          completed([responseCall("a", "late")]),
        );
      },
    }),
    model: "test",
    tools: [echo],
    signal: control.signal,
    onEvent: (e) => {
      if (e.type === "text") control.abort();
    },
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.calls, 0);
});

test("HTTP errors identify the service and request without echoing the error body", async () => {
  const provider = openaiResponses({
    apiKey: "fake-key",
    fetch: async () =>
      new Response("fake-key private prompt", {
        status: 429,
        headers: { "x-request-id": "req_123" },
      }),
  });
  const r = await run("test", { provider, model: "test" });
  assert.equal(r.status, "failed");
  assert.match(r.error.message, /api\.openai\.com HTTP 429 .*quota.*req_123/);
  assert.doesNotMatch(r.error.message, /fake-key|private prompt/);
});

test("custom Chat providers select stream usage and reasoning independently", async () => {
  const { chat } = await import("@hargeness/provider-http");
  for (const streamUsage of [true, false])
    for (const reasoningDetails of [true, false]) {
      const details = [{ type: "reasoning.text", text: "state" }];
      let body;
      const provider = chat(
        {
          apiKey: "test",
          fetch: async (_, init) => {
            body = JSON.parse(init.body);
            return response(
              frame({ content: "ok", reasoning_details: details }, "stop"),
              "[DONE]",
            );
          },
        },
        "https://example.org",
        { streamUsage, reasoningDetails },
      );
      const result = await run("test", {
        provider,
        model: "test",
        history: [
          {
            role: "assistant",
            text: "a",
            metadata: { reasoning_details: details },
          },
        ],
      });
      assert.equal(result.status, "completed");
      assert.equal(
        body.stream_options?.include_usage,
        streamUsage ? true : undefined,
      );
      assert.deepEqual(
        body.messages[0].reasoning_details,
        reasoningDetails ? details : undefined,
      );
      assert.deepEqual(
        result.messages.at(-1).metadata?.reasoning_details,
        reasoningDetails ? details : undefined,
      );
    }
});
