import test from "node:test";
import assert from "node:assert/strict";
import { run } from "@hagent/core";
import { openai, openaiResponses } from "@hagent/provider-openai";
import { openrouter } from "@hagent/provider-openrouter";
import {
  moderateText,
  openaiModeration,
  ModerationError,
} from "@hagent/moderation";

const clean = {
  flagged: false,
  categories: { test: false },
  scores: { test: 0 },
};
const model = "synthetic";
const fake = (generate) => ({
  capabilities: { tools: true, streaming: true },
  generate,
});
const request = () => ({
  model,
  messages: [{ role: "user", text: "質問" }],
  signal: new AbortController().signal,
  tools: [],
  onUsage() {},
  onText: assert.fail,
  onReasoning: assert.fail,
});
const wire = {
  flagged: false,
  categories: { test: false },
  category_scores: { test: 0.001 },
};
const classification = (flagged = false) =>
  Response.json({
    results: [
      {
        flagged,
        categories: { test: flagged },
        category_scores: { test: flagged ? 0.99 : 0.01 },
      },
    ],
  });

for (const [name, connect, url] of [
  ["OpenAI", openai, "https://api.openai.com/v1/chat/completions"],
  ["OpenRouter", openrouter, "https://openrouter.ai/api/v1/chat/completions"],
]) {
  for (const rejected of ["input", "output", null]) {
    test(name + " text moderation / " + (rejected ?? "allow"), async () => {
      const stages = [],
        events = [];
      const classify = openaiModeration({
        apiKey: "moderator",
        fetch: async (endpoint, init) => {
          assert.equal(endpoint, "https://api.openai.com/v1/moderations");
          assert.equal(init.redirect, "error");
          assert.equal(init.headers.authorization, "Bearer moderator");
          const stage = stages.length ? "output" : "input";
          stages.push(stage);
          assert.deepEqual(JSON.parse(init.body), {
            model: "omni-moderation-latest",
            input: stage === "input" ? "質問" : "答え",
          });
          assert.ok(!events.some((e) => e.type === "text"));
          return classification(stage === rejected);
        },
      });
      const base = connect({
        apiKey: "generator",
        fetch: async (endpoint, init) => {
          assert.equal(endpoint, url);
          assert.equal(init.headers.authorization, "Bearer generator");
          stages.push("generate");
          const data = {
            choices: [
              {
                index: 0,
                delta: {
                  content: "答え",
                  reasoning: "private",
                  reasoning_details: [{ text: "private" }],
                },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 1,
              completion_tokens: 2,
              total_tokens: 3,
              extra: "private",
            },
          };
          return new Response(
            "data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      });
      const provider = moderateText(base, { classify });
      assert.deepEqual(provider.capabilities, {
        tools: false,
        streaming: false,
      });
      const result = await run("質問", {
        provider,
        model,
        system: "system",
        onEvent: (e) => events.push(e),
      });
      assert.deepEqual(
        stages,
        rejected === "input" ? ["input"] : ["input", "generate", "output"],
      );
      assert.doesNotMatch(JSON.stringify([events, result]), /private/);
      if (rejected !== "input")
        assert.deepEqual(result.usage, [
          { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        ]);
      if (rejected) {
        assert.equal(result.status, "failed");
        assert.ok(result.error instanceof ModerationError);
        assert.equal(result.error.stage, rejected);
        assert.equal(result.error.reason, "block");
        assert.doesNotMatch(JSON.stringify([result, events]), /答え/);
      } else {
        assert.equal(result.status, "completed");
        assert.deepEqual(
          events.filter((e) => e.type === "text"),
          [{ type: "text", delta: "答え" }],
        );
      }
    });
  }
}

test("local policy may review, but invalid decisions or exceptions never authorize", async () => {
  for (const [decide, reason] of [
    [() => "review", "review"],
    [() => true, "unavailable"],
    [
      () => {
        throw Error("private");
      },
      "unavailable",
    ],
  ]) {
    const provider = moderateText(fake(assert.fail), {
      classify: async () => clean,
      decide,
    });
    await assert.rejects(provider.generate(request()), {
      reason,
      stage: "input",
      message: "Moderation input: " + reason,
    });
  }
});

test("trusted history skips only earlier turns, snapshots text and drops side channels", async () => {
  for (const history of ["all", "trusted"]) {
    const input = request(),
      seen = [];
    input.messages.unshift(
      { role: "user", text: "before" },
      { role: "assistant", text: "old", metadata: { secret: true } },
      { role: "user", text: "追加", additional: true },
    );
    const guarded = moderateText(
      fake(async (req) => {
        assert.equal(req.onReasoning, undefined);
        assert.equal(req.messages[1].metadata, undefined);
        assert.equal(req.messages.at(-1).text, "質問");
        req.onText("draft");
        return { text: "final", metadata: { secret: true } };
      }),
      {
        history,
        classify: async (text, { stage }) => {
          seen.push([stage, text]);
          input.messages.at(-1).text = "changed";
          return { ...clean, flagged: true };
        },
        decide: (r, ctx) =>
          r.flagged && !ctx.signal.aborted ? "allow" : "block",
      },
    );
    assert.deepEqual(await guarded.generate(input), { text: "final" });
    assert.deepEqual(seen, [
      [
        "input",
        history === "trusted" ? "追加\n質問" : "before\nold\n追加\n質問",
      ],
      ["output", "final"],
    ]);
  }
});

test("unsupported channels cannot reach a model or return a tool call", async () => {
  for (const patch of [
    { tools: [{}] },
    { messages: [{ role: "user", text: "a", images: [{}] }] },
    { messages: [{ role: "tool", text: "a" }, ...request().messages] },
    {
      messages: [
        { role: "assistant", text: "a", calls: [{}] },
        ...request().messages,
      ],
    },
  ]) {
    const p = moderateText(fake(assert.fail), { classify: assert.fail });
    await assert.rejects(p.generate({ ...request(), ...patch }), {
      reason: "unsupported",
      stage: "input",
    });
  }
  const p = moderateText(
    fake(async () => ({ text: "hidden", calls: [{}] })),
    { classify: async () => clean },
  );
  await assert.rejects(p.generate(request()), {
    reason: "unsupported",
    stage: "output",
  });
});

test("classifier errors are closed and redact upstream content", async () => {
  for (const reply of [
    () => Response.json({ results: [] }),
    () => Response.json({ results: [wire, wire] }),
    () => Response.json({ results: [{ ...wire, flagged: "false" }] }),
    () =>
      Response.json({ results: [{ ...wire, category_scores: { test: 1.1 } }] }),
    () =>
      Response.json({ results: [{ ...wire, categories: { other: true } }] }),
    () => Response.json({ results: [{ ...wire, categories: { test: true } }] }),
    () => new Response("private"),
    () => {
      throw Error("private");
    },
  ]) {
    const classify = openaiModeration({ apiKey: "test", fetch: reply });
    await assert.rejects(
      classify("private", { stage: "input", signal: request().signal }),
      {
        name: "ModerationError",
        message: "Moderation input: unavailable",
      },
    );
  }
  assert.throws(() => openaiModeration({ apiKey: " " }));
  assert.throws(() => openaiModeration({ apiKey: "key", timeoutMs: 0 }));
});

test("429 on output holds the reply without a second generation or retry", async () => {
  let checks = 0,
    calls = 0;
  const classify = openaiModeration({
    apiKey: "test",
    fetch: async () =>
      ++checks === 1
        ? classification()
        : new Response("private", { status: 429 }),
  });
  const p = moderateText(
    fake(async () => {
      calls++;
      return { text: "private" };
    }),
    { classify },
  );
  await assert.rejects(p.generate(request()), {
    stage: "output",
    reason: "unavailable",
    status: 429,
  });
  assert.equal(checks, 2);
  assert.equal(calls, 1);
});

test("cancellation at either check prevents further delivery", async () => {
  for (const stop of ["input", "output"]) {
    const cancel = new AbortController();
    let calls = 0;
    const provider = moderateText(
      fake(async () => {
        calls++;
        return { text: "secret" };
      }),
      {
        classify: async (_, { stage }) => {
          if (stage === stop) cancel.abort();
          return clean;
        },
      },
    );
    const result = await run("hi", { provider, model, signal: cancel.signal });
    assert.equal(result.status, "cancelled");
    assert.equal(calls, stop === "input" ? 0 : 1);
    assert.equal(result.text, "");
  }
});

test("moderation timeout aborts fetch and fails closed", async () => {
  const classify = openaiModeration({
    apiKey: "test",
    timeoutMs: 10,
    fetch: async (_, { signal }) => {
      await new Promise((_, reject) => {
        const timer = setTimeout(() => reject(Error("late")), 500);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    },
  });
  await assert.rejects(
    moderateText(fake(assert.fail), { classify }).generate(request()),
    { reason: "unavailable" },
  );
});

test("Responses deltas and encrypted reasoning stay private across turns", async () => {
  let i = 0;
  const provider = moderateText(
    openaiResponses({
      apiKey: "demo",
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        assert.equal(body.store, false);
        assert.doesNotMatch(init.body, /secret/);
        if (i++)
          assert.deepEqual(body.input[1], {
            role: "assistant",
            content: "answer",
          });
        const frames = [
          { type: "response.output_text.delta", delta: "secret draft" },
          {
            type: "response.completed",
            response: {
              status: "completed",
              output: [
                { type: "reasoning", encrypted_content: "secret data" },
                {
                  type: "message",
                  content: [{ type: "output_text", text: "answer" }],
                },
              ],
            },
          },
        ];
        return new Response(
          frames
            .map((frame) => "data: " + JSON.stringify(frame) + "\n\n")
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    }),
    { classify: async () => clean },
  );
  const events = [];
  const options = { provider, model, onEvent: (e) => events.push(e) };
  const first = await run("hi", options);
  const next = await run("again", { ...options, history: first.messages });
  assert.equal(first.text, "answer");
  assert.equal(next.text, "answer");
  assert.equal(i, 2);
  assert.doesNotMatch(JSON.stringify([first, next, events]), /secret/);
});
