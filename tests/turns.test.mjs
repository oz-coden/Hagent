import test from "node:test";
import assert from "node:assert/strict";
import { run, imageInput } from "@hagent/core";
import { turn, advance, compress } from "@hagent/turns";
import { session } from "@hagent/interface-cli";
import { openai, openaiResponses } from "@hagent/provider-openai";
import { gemini } from "@hagent/provider-gemini";
import { openrouter } from "@hagent/provider-openrouter";
const model = (generate) => ({
  provider: { capabilities: { streaming: false, tools: true }, generate },
  model: "default",
});
const later = {
  text: "",
  calls: [
    {
      name: "schedule_resume",
      args: { after: 10000, instruction: "check", data: { ci: 42 } },
      id: "1",
    },
  ],
};
test("durable turn counts only autonomous resumes and carries tool results", async () => {
  const t = turn("start", { maxResumes: 1, maxRequests: 2, maxCalls: 1 });
  await advance(
    t,
    model(async () => later),
    () => 0,
  );
  assert.equal(t.status, "waiting");
  assert.deepEqual(t.wake.data, { ci: 42 });
  const restored = JSON.parse(JSON.stringify(t));
  const r = await advance(
    restored,
    model(async (req) => {
      assert.deepEqual(
        req.messages.map((m) => m.role),
        ["user", "assistant", "tool", "user"],
      );
      assert.equal(req.messages.at(-1).text, "check");
      assert.equal(req.tools.length, 0);
      return { text: "done" };
    }),
    () => 10000,
  );
  assert.equal(r.status, "completed");
  assert.equal(restored.requests, 2);
  assert.equal(restored.calls, 1);
  assert.equal(restored.resumes, 1);
});
test("turn budget and deadline survive suspension", async () => {
  for (const limits of [{ maxRequests: 1 }, { deadline: 10001 }]) {
    const t = turn("start", { maxResumes: 3, ...limits });
    await advance(
      t,
      model(async () => later),
      () => 0,
    );
    const result = await advance(t, model(() => assert.fail()), () => 10002);
    assert.equal(result.status, "limited");
    assert.equal(result.limit, limits.deadline ? "deadline" : "requests");
  }
});
test("an exhausted wake allowance is distinct from a zero request budget", async () => {
  const t = turn("start", { maxResumes: 1 });
  await advance(t, model(async () => later), () => 0);
  t.limits.maxResumes = 0;
  const result = await advance(t, model(() => assert.fail()), () => 10000);
  assert.equal(result.status, "limited");
  assert.equal(result.limit, "resume");
});
test("compaction never splits a retained request from its clarification", async () => {
  const history = [
    { role: "user", text: "old".repeat(50) },
    { role: "assistant", text: "old answer" },
    { role: "user", text: "keep" },
    { role: "assistant", text: "initial answer" },
    { role: "user", text: "clarify", additional: true },
    { role: "assistant", text: "final answer" },
  ];
  const policy = {
    revision: "1", model: "test", overhead: 0,
    count: messages => JSON.stringify(messages).length,
    compact: { keep: 1, label: "test", summarize: async () => "old" },
  };
  const result = await compress(history, undefined, policy, "", false, new AbortController().signal);
  assert.equal(result.summary.end, 2);
});
test("instructions received during a tool skip only unstarted work with matched call IDs", async () => {
  const t = turn("one", { maxResumes: 0 });
  let calls = 0;
  const result = await advance(t, {
    ...model(async (req) => {
      if (req.messages.length === 1)
        return {
          text: "",
          calls: ["1", "2"].map((id) => ({ id, name: "work", args: {} })),
        };
      assert.deepEqual(
        req.messages.slice(-2).map((m) => m.text),
        ["two", "three"],
      );
      assert.deepEqual(
        req.messages.filter((m) => m.role === "tool").map((m) => m.id),
        ["1", "2"],
      );
      return { text: "done" };
    }),
    tools: [
      {
        name: "work",
        description: "",
        parameters: { type: "object" },
        execute() {
          calls++;
          t.instructions.push("two", "three");
          return "done";
        },
      },
    ],
  });
  assert.equal(calls, 1);
  assert.equal(result.status, "completed");
});
test("CLI wake by instruction cancels timer and does not consume a resume", async (t) => {
  let n = 0;
  const cli = session({
    limits: { maxResumes: 1 },
    agent: () =>
      model(async (req) => {
        if (!n++) return later;
        assert.equal(req.messages.at(-1).text, "now");
        assert.ok(req.tools.some((t) => t.name === "schedule_resume"));
        return { text: "ok" };
      }),
  });
  t.after(() => cli.close());
  assert.equal((await cli.submit("start")).status, "waiting");
  assert.equal((await cli.submit("now")).status, "completed");
});
test("CLI temporary session retains only local context until clear", async (t) => {
  const seen = [];
  const cli = session({
    temporary: true,
    agent: () => ({
      ...model(async (r) => {
        seen.push([r.messages.length, r.tools.length]);
        return { text: "ok" };
      }),
      tools: [{ name: "memory" }],
    }),
  });
  t.after(() => cli.close());
  await cli.submit("one");
  await cli.submit("two");
  await cli.clear();
  await cli.submit("new");
  assert.deepEqual(seen, [
    [1, 0],
    [3, 0],
    [1, 0],
  ]);
});
const image = imageInput("secret.png", "image/png", Buffer.from("pixels"));
for (const factory of [openai, openaiResponses, openrouter, gemini]) {
  test(
    "native image request and metadata-only mode: " + factory.name,
    async () => {
      const bodies = [];
      const provider = factory({
        apiKey: "test",
        fetch: async (url, init) => {
          bodies.push(JSON.parse(init.body));
          return new Response("", { status: 400 });
        },
      });
      for (const choice of ["vision", false])
        await run("describe", {
          provider,
          model: "default",
          images: [image],
          vision: () => choice,
        });
      assert.equal(bodies.length, 2);
      assert.ok(JSON.stringify(bodies[0]).includes(image.data));
      assert.ok(!JSON.stringify(bodies[1]).includes(image.data));
      assert.ok(JSON.stringify(bodies[1]).includes("secret.png"));
    },
  );
}

test("vision selection survives manual and automatic wakes, and denies revoked access", async () => {
  for (const mode of ["auto", "manual", "revoked", "legacy"]) {
    const t = turn("read image", { maxResumes: 2 });
    const seen = [];
    const agent = {
      ...model(async (req) => {
        seen.push(req.model);
        return seen.length === 1 ? later : { text: "ok" };
      }),
      vision: (prompt) => (prompt === "read image" ? "vision" : false),
    };
    await advance(t, { ...agent, images: [image] }, () => 0);
    const restored = JSON.parse(JSON.stringify(t));
    assert.equal(restored.visionModel, "vision");
    if (mode === "legacy") delete restored.visionModel;
    if (mode === "manual") restored.instructions.push("inspect now");
    if (mode === "revoked") agent.vision = () => false;
    const res = await advance(restored, agent, () => 10000);
    assert.equal(res.status, mode === "revoked" ? "failed" : "completed");
    assert.deepEqual(
      seen,
      mode === "revoked" ? ["vision"] : ["vision", "vision"],
    );
  }
});

test("temporary CLI retains host limits without exposing wake", async (t) => {
  for (const limits of [{ maxRequests: 0 }, { deadline: 0 }]) {
    let calls = 0;
    const s = session({
      temporary: true,
      limits: { maxResumes: 2, ...limits },
      agent: () =>
        model(async () => {
          calls++;
          return { text: "ok" };
        }),
    });
    t.after(() => s.close());
    assert.equal((await s.submit("test")).status, "limited");
    assert.equal(calls, 0);
  }
});
test("CLI recovers from agent setup failure and owns its history", async (t) => {
  let first = true;
  const seen = [];
  const s = session({
    agent: () => {
      if (first) {
        first = false;
        throw Error("setup");
      }
      return model(async ({ messages }) => {
        seen.push(messages.map((m) => m.text));
        return { text: "done" };
      });
    },
  });
  t.after(() => s.close());
  await assert.rejects(async () => s.submit("lost"), /setup/);
  const result = await s.submit("first");
  result.messages[0].text = "edited";
  await s.submit("second");
  assert.deepEqual(seen, [["first"], ["first", "done", "second"]]);
});
test("one turn cannot consume its remaining request twice", async () => {
  const state = turn("start", { maxResumes: 0, maxRequests: 1 });
  const gate = Promise.withResolvers();
  let requests = 0;
  const config = model(async () => {
    if (++requests === 1) await gate.promise;
    return { text: "ok" };
  });
  const first = advance(state, config);
  try {
    await assert.rejects(advance(state, config), /in progress/);
  } finally {
    gate.resolve();
    await first;
  }
  assert.equal(requests, 1);
});

test("CLI history is detached from the returned result", async (t) => {
  const seen = [];
  const s = session({
    agent: () =>
      model(async ({ messages }) => {
        seen.push(messages.map((m) => m.text));
        return { text: "done" };
      }),
  });
  t.after(() => s.close());
  const first = await s.submit("original");
  first.messages[0].text = "changed";
  await s.submit("later");
  assert.deepEqual(seen[1], ["original", "done", "later"]);
});

test("simultaneous manual inputs claim a waiting CLI turn once", async (t) => {
  const prompts = [];
  const cli = session({
    limits: { maxResumes: 1 },
    agent: () =>
      model(async ({ messages }) => {
        prompts.push(messages.at(-1).text);
        return prompts.length === 1 ? later : { text: "ok" };
      }),
  });
  t.after(() => cli.close());
  assert.equal((await cli.submit("start")).status, "waiting");
  const results = await Promise.all([cli.submit("one"), cli.submit("two")]);
  assert.equal(results[0], results[1]);
  assert.deepEqual(prompts, ["start", "one\ntwo"]);
});
