import test from "node:test";
import assert from "node:assert/strict";
import { openRouter, generationUsage } from "@hargeness/provider-openrouter";
import { webTools } from "@hargeness/tool-web";
import { openProject } from "../apps/studio/service.mjs";
import { setTimeout as wait } from "node:timers/promises";
import { fixture, submission } from "./studio-fixture.mjs";

const model = "example/text",
  priceCaps = { prompt: "1", completion: "2", request: "0", image: "0" };
const route = {
  id: "router",
  model,
  api: "openrouter",
  only: ["example"],
  ignore: ["excluded"],
  priceCaps,
  inputPerK: 1000,
  outputPerK: 2000,
};
const router = () =>
  openRouter({ ...route, apiKey: "synthetic", models: [model] });
const u = {
  prompt_tokens: 100,
  completion_tokens: 10,
  cost: 0.000023,
  prompt_tokens_details: { cached_tokens: 80 },
  completion_tokens_details: { reasoning_tokens: 3 },
};
const input = {
  run: "run",
  attempt: "one",
  model,
  instructions: "",
  messages: [{ role: "user", content: [{ kind: "text", text: "hi" }] }],
  maxOutput: 100,
  tools: [],
  choice: "none",
  retention: ["no-store", "zdr"],
  stream: false,
};
const io = () => ({
  signal: AbortSignal.timeout(10000),
  async observe() {},
  delta() {},
});
const chunk = (id, delta, finish_reason = null) => ({
  id,
  provider: "Example",
  model,
  choices: [{ index: 0, delta, finish_reason }],
});
const sse = (...events) =>
  new Response(
    ": keepalive\n\n" +
      events
        .map(
          (x) =>
            "data: " + (typeof x === "string" ? x : JSON.stringify(x)) + "\n\n",
        )
        .join(""),
  );
const reply = (id, delta, finish) =>
  sse(
    chunk(id, delta, finish),
    { ...chunk(id, {}, finish), usage: u },
    "[DONE]",
  );
const fn = (id, name, args) => ({
  index: 0,
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
const url = "https://docs.example.org/help";
const data = {
  results: [{ url, title: "Help", content: "Read this" }],
  usage: { credits: 1 },
};
const address = "93.184.216.34";
const bytes = (x) => new TextEncoder().encode(x);
const result = (data) => ({
  status: 200,
  mime: "application/json",
  bytes: bytes(JSON.stringify(data)),
  peer: address,
});
const service = (service) => ({
  service,
  minute: 3,
  day: 20,
  principalDay: 10,
  scopeDay: 20,
  taskDay: 20,
  month: 30,
  requestMicros: 4,
  unitMicros: 1,
  maxUnits: 2,
  monthlyMicros: 400,
});
function setup(t) {
  const f = fixture();
  let h;
  f.p.models = [route];
  f.p.exportToOpenRouter = true;
  t.after(async () => {
    await h?.close();
    await f.clean();
  });
  return {
    p: f.p,
    async open(opts = {}) {
      h = await openProject(f.p, f.state, { routerKey: "synthetic", ...opts });
      return h;
    },
  };
}
async function run(h) {
  const r = { ...submission("web test"), route: "router" };
  await h.submit(r);
  for (let i = 0; i < 500; i++) {
    const v = await h.snapshot(r);
    if (!v.active) return { ...v, detail: await h.detail(r) };
    await wait(5);
  }
  assert.fail("turn did not finish");
}
test("Studio router -> validated search -> pinned page -> answer with private continuation and shared ledger", async (t) => {
  const f = setup(t);
  f.p.web = { search: true, pages: true };
  f.p.exportToWeb = true;
  f.p.services = ["web_search", "web_fetch"].map(service);
  const stream = [],
    external = [];
  t.mock.method(globalThis, "fetch", async (endpoint, opt) => {
    assert.equal(endpoint, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(opt.redirect, "error");
    const q = JSON.parse(opt.body);
    stream.push(q);
    assert.deepEqual(q.provider, {
      data_collection: "deny",
      zdr: true,
      require_parameters: true,
      allow_fallbacks: false,
      only: route.only,
      ignore: route.ignore,
      max_price: priceCaps,
    });
    assert.equal(q.store, false);
    assert.equal(q.model, model);
    if (stream.length === 1)
      return sse(
        chunk("gen-1", {
          role: "assistant",
          reasoning_details: [
            { type: "reasoning.encrypted", index: 0, data: "hidden" },
          ],
          tool_calls: [
            {
              ...fn("one", "web_search", {}),
              function: { name: "web_search", arguments: '{"query":' },
            },
          ],
        }),
        chunk(
          "gen-1",
          { tool_calls: [{ index: 0, function: { arguments: '"hello"}' } }] },
          "tool_calls",
        ),
        { ...chunk("gen-1", { content: null }, "tool_calls"), usage: u },
        "[DONE]",
      );
    if (stream.length === 2) {
      assert.equal(q.messages.at(-2).reasoning_details[0].data, "hidden");
      assert.match(q.messages.at(-1).content, /docs.example.org/);
      return reply(
        "gen-2",
        { tool_calls: [fn("two", "web_fetch", { url })] },
        "tool_calls",
      );
    }
    assert.match(q.messages.at(-1).content, /Example text/);
    return reply("gen-3", { content: "完了" }, "stop");
  });
  const h = await f.open({
    searchKey: "synthetic-search",
    webTransport: {
      async resolve() {
        return [address];
      },
      async exchange(r) {
        external.push(r);
        assert.equal(r.address, address);
        if (r.url === url) {
          assert.deepEqual(r.headers, {});
          return {
            ...result({}),
            mime: "text/html",
            bytes: bytes("<p>Example text</p>"),
          };
        }
        assert.equal(r.headers.authorization, "Bearer synthetic-search");
        return result(data);
      },
    },
  });
  const v = await run(h);
  assert.equal(v.detail.status, "done");
  assert.equal(v.detail.text, "完了");
  assert.equal(v.detail.completedOps, 2);
  assert.equal(v.money.spent, 69);
  assert.equal(v.usage.input, 300);
  assert.equal(v.usage.output, 30);
  assert.deepEqual(
    v.services.map((s) => s.spent),
    [5, 5],
  );
  assert.equal(external.length, 2);
  assert.equal(v.detail.charges[0].supplier, "Example");
  assert.doesNotMatch(JSON.stringify([v, h.info]), /hidden|synthetic-search/);
});
test("only explicit fallback candidates run, first reservation survives; no fallback after visible text", async (t) => {
  for (const partial of [false, true]) {
    const f = setup(t);
    f.p.models = [
      { ...route, fallback: ["alt"] },
      { ...route, id: "alt", model: "other/model" },
    ];
    let n = 0;
    const mock = t.mock.method(globalThis, "fetch", async (_url, opt) => {
      n++;
      if (n === 1)
        return partial
          ? sse(chunk("g", { content: "partial" }))
          : new Response("", { status: 503 });
      assert.equal(JSON.parse(opt.body).model, "other/model");
      return sse(
        {
          ...chunk("g2", { content: "ok" }, "stop"),
          model: "other/model",
          usage: u,
        },
        "[DONE]",
      );
    });
    const v = await run(await f.open());
    mock.mock.restore();
    assert.equal(v.detail.status, partial ? "failed" : "done");
    assert.equal(n, partial ? 1 : 2);
    assert.equal(v.usage.pending, 1);
    assert.ok(v.money.reserved > 0);
    assert.equal(v.money.spent, partial ? 0 : 23);
  }
});
test("router rejects missing permissions, stale continuation, partial calls and misbound evidence", async (t) => {
  const f = setup(t);
  f.p.exportToOpenRouter = false;
  await assert.rejects(f.open());
  const p = router();
  const observations = [];
  const callbacks = {
    ...io(),
    async observe(e) {
      observations.push(e);
    },
  };
  const mock = t.mock.method(globalThis, "fetch", async () =>
    sse(chunk("lost", { tool_calls: [fn("one", "read", {})] }, "tool_calls")),
  );
  for (const extra of [
    { options: { store: true } },
    { model: "other/x" },
    { retention: ["unknown"] },
    { prior: { handle: {}, expiresMs: 1 } },
  ]) {
    assert.equal(
      (await p.request({ ...input, ...extra }, callbacks)).code,
      "unsupported",
    );
  }
  assert.equal(mock.mock.callCount(), 0);
  assert.equal(
    (await p.request({ ...input, stream: true }, callbacks)).code,
    "invalid",
  );
  assert.equal(observations[0].generation, "lost");
  mock.mock.mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          id: "g",
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
          usage: { ...u, cost: 1e-7 },
        }),
      ),
  );
  assert.equal((await p.request(input, callbacks)).finish, "stop");
  assert.equal(observations.at(-1).usage.cost.amount, "0.0000001");
  mock.mock.mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          data: {
            id: "g",
            model,
            provider_name: "Example",
            total_cost: 0,
            native_tokens_prompt: 3,
            native_tokens_completion: 2,
          },
        }),
      ),
  );
  await assert.rejects(generationUsage("synthetic", "wrong", callbacks.signal));
  const lookup = await generationUsage("synthetic", "g", callbacks.signal);
  assert.equal(lookup.usage.cost.amount, "0");
  assert.equal(lookup.supplier, "Example");
  assert.equal(lookup.actualModel, model);
});
function webHarness() {
  const c = {
    scope: "s",
    principal: "p",
    audience: "self",
    intent: "i",
    run: "a",
    operation: "op",
    signal: AbortSignal.timeout(20000),
    async recheck() {},
  };
  const state = {
    addresses: [address],
    reply: result(data),
    sends: 0,
    allow: true,
  };
  const [search, page, weather] = webTools({
    searchKey: "offline",
    weatherKey: "offline",
    allowed: async () => state.allow,
    transport: {
      async resolve() {
        return state.addresses;
      },
      async exchange() {
        state.sends++;
        return state.reply;
      },
    },
  });
  async function go(tool, x, ctx = c) {
    return tool.perform(await tool.plan(x, ctx), ctx);
  }
  return {
    state,
    c,
    search: () => go(search, { query: "q" }),
    fetch: (ctx = c) => go(page, { url }, ctx),
    weather: () => go(weather, { latitude: 32, longitude: 132 }),
  };
}
test("all raw results validated before a source is admitted; empty array distinct from missing results", async () => {
  const h = webHarness();
  const good = data.results[0];
  for (const broken of [
    {},
    { results: null },
    { results: "wrong" },
    { results: [{ ...good, content: " " }] },
    { results: [...Array(5).fill(good), {}] },
    { ...data, usage: { credits: -1 } },
    ...[
      "http://example.org",
      "https://127.0.0.1/",
      "https://u:p@docs.example.org/",
      "https://docs.example.org:9443/",
    ].map((url) => ({ results: [{ ...good, url }] })),
  ]) {
    h.state.reply = result(broken);
    await assert.rejects(h.search());
    await assert.rejects(h.fetch());
  }
  h.state.reply = result({ results: [] });
  const r = await h.search();
  assert.equal(r.units, undefined);
  assert.equal(r.value.untrusted, "[]");
  h.state.reply = result(data);
  await h.search();
  await assert.rejects(h.fetch({ ...h.c, run: "b" }));
  h.state.allow = false;
  await assert.rejects(h.fetch());
});
test("web transport rejects mixed DNS, wrong peer, redirect, encoded and oversized content; weather shape validated", async () => {
  const h = webHarness();
  await h.search();
  for (const ip of [
    "10.0.0.2",
    "::1",
    "::ffff:192.168.1.1",
    "2001:db8::1",
    "169.254.0.1",
    "0.0.0.0",
    "fe80::1",
  ]) {
    h.state.addresses = [address, ip];
    await assert.rejects(h.fetch());
  }
  assert.equal(h.state.sends, 1);
  h.state.addresses = [address];
  for (const invalid of [
    { peer: "1.1.1.1" },
    { status: 302 },
    { encoding: "gzip" },
    { bytes: new Uint8Array(1048577) },
    { mime: "image/png" },
  ]) {
    h.state.reply = { ...result({}), mime: "text/plain", ...invalid };
    await assert.rejects(h.fetch());
  }
  h.state.reply = result({});
  await assert.rejects(h.weather());
  h.state.reply = result({
    cod: 200,
    main: { temp: 9 },
    weather: [{ description: "cloudy" }],
  });
  assert.match((await h.weather()).value.untrusted, /cloudy/);
});

test("a held first attempt can exhaust the budget before fallback", async (t) => {
  const f = setup(t);
  f.p.models = [
    { ...route, requestMicros: 600000, fallback: ["alt"] },
    { ...route, id: "alt", model: "other/model", requestMicros: 600000 },
  ];
  const calls = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("", { status: 503 }),
  );
  const v = await run(await f.open());
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(v.detail.status, "failed");
  assert.equal(v.usage.pending, 1);
  assert.ok(v.money.reserved >= 600000);
});

test("an opaque router continuation is restricted to its original run and prefix", async (t) => {
  const p = router();
  const calls = t.mock.method(globalThis, "fetch", async () =>
    sse(
      chunk("g", { tool_calls: [fn("one", "read", {})] }, "tool_calls"),
      "[DONE]",
    ),
  );
  const turn = await p.request({ ...input, stream: true }, io());
  assert.equal(turn.finish, "calls");
  const messages = [
    ...input.messages,
    { role: "assistant", content: turn.content, calls: turn.calls },
    { role: "tool", id: "one", status: "ok", body: {} },
  ];
  const next = { ...input, messages, prior: turn.next };
  for (const change of [
    { run: "another" },
    { instructions: "changed" },
    { messages: messages.slice(1) },
  ]) {
    assert.equal(
      (await p.request({ ...next, ...change }, io())).code,
      "unsupported",
    );
  }
  p.dispose(turn.next);
  assert.equal((await p.request(next, io())).code, "unsupported");
  assert.equal(calls.mock.callCount(), 1);
});
test("OpenRouter terminal usage is accounting only and must match the completed choice", async (t) => {
  const end = chunk("g", { content: "answer" }, "stop");
  end.choices[0].native_finish_reason = "end_turn";
  const choice = { ...end.choices[0], delta: {} };
  const tail = (overrides = {}) => ({
    ...end,
    choices: [{ ...choice, ...overrides }],
    usage: u,
  });
  let frames;
  t.mock.method(globalThis, "fetch", async () => sse(end, ...frames));
  const read = async (...xs) => {
    frames = xs;
    const seen = [],
      shown = [];
    const result = await router().request(
      { ...input, stream: true },
      {
        ...io(),
        delta(s) {
          shown.push(s);
        },
        async observe(e) {
          if (e.usage) seen.push(e.usage);
        },
      },
    );
    assert.deepEqual(shown, ["answer"]);
    return { result, seen };
  };
  for (const last of [
    tail(),
    tail({ delta: { content: "", role: "assistant" } }),
    { ...tail(), choices: [] },
  ]) {
    const { result, seen } = await read(last, "[DONE]");
    assert.equal(result.finish, "stop");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].cost.amount, "0.000023");
  }
  for (const bad of [
    tail({ index: 1 }),
    tail({ finish_reason: "tool_calls" }),
    tail({ native_finish_reason: "other" }),
    tail({ delta: { content: "again" } }),
    tail({ delta: { reasoning: "again" } }),
    tail({ delta: { tool_calls: [fn("two", "read", {})] } }),
    { ...tail(), id: "other" },
    { ...tail(), provider: "Other" },
    { ...tail(), choices: [choice, choice] },
  ])
    assert.equal((await read(bad, "[DONE]")).result.code, "invalid");
  for (const xs of [[tail()], [tail(), tail(), "[DONE]"], ["[DONE]", tail()]])
    assert.equal((await read(...xs)).result.code, "invalid");
});
test("Studio reserves the fixed page and weather unit before sending even with maxUnits zero", async (t) => {
  for (const name of ["web_fetch", "weather"])
    for (const unitMicros of [10, 0]) {
      const f = setup(t),
        page = name === "web_fetch";
      f.p.exportToWeb = true;
      f.p.web = { pages: page, weather: !page, direct: [url] };
      f.p.services = [
        {
          ...service(name),
          monthlyMicros: 0,
          unitMicros,
          requestMicros: 0,
          maxUnits: 0,
        },
      ];
      let sends = 0,
        calls = 0;
      const mock = t.mock.method(globalThis, "fetch", async () =>
        ++calls === 1
          ? reply(
              "first",
              {
                tool_calls: [
                  fn(
                    "one",
                    name,
                    page ? { url } : { latitude: 35, longitude: 139 },
                  ),
                ],
              },
              "tool_calls",
            )
          : reply("second", { content: "ok" }, "stop"),
      );
      const v = await run(
        await f.open({
          weatherKey: "synthetic",
          webTransport: {
            async resolve() {
              return [address];
            },
            async exchange() {
              sends++;
              return page
                ? {
                    status: 200,
                    mime: "text/plain",
                    bytes: bytes("page"),
                    peer: address,
                  }
                : result({
                    cod: 200,
                    weather: [{ description: "sun" }],
                    main: { temp: 16 },
                  });
            },
          },
        }),
      );
      mock.mock.restore();
      assert.equal(calls, 2);
      assert.equal(sends, unitMicros ? 0 : 1);
      assert.equal(v.services[0].calls, sends);
      assert.equal(v.detail.completedOps, sends);
      assert.equal(v.services[0].spent, 0);
    }
});
test("an interrupted stream retains the price reported before the missing terminator", async (t) => {
  const f = setup(t);
  t.mock.method(globalThis, "fetch", async () =>
    sse(chunk("g", { content: "answer" }, "stop"), {
      ...chunk("g", {}, "stop"),
      usage: u,
    }),
  );
  const v = await run(await f.open());
  assert.equal(v.detail.status, "failed");
  assert.equal(v.money.spent, 23);
  assert.equal(v.detail.charges[0].usageState, "measured");
});
