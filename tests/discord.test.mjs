import { EventEmitter } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { createDiscordInterface, toolCommand } from "@hagent/interface-discord";
const client = () => Object.assign(new EventEmitter(), { user: { id: "42" } });
function ask(id, channelId = "a", flags = {}) {
  const sent = [],
    record = (m) => sent.push(m);
  return {
    id,
    channelId,
    commandName: "ask",
    user: { id: "me" },
    sent,
    options: {
      getString: (k) => (k === "prompt" ? id : flags[k]),
      getBoolean: (k) => !!flags[k],
    },
    reply: record,
    editReply: record,
    followUp: record,
  };
}
const agent = (generate) => () => ({
  model: "mock",
  provider: { generate, capabilities: { streaming: true, tools: true } },
});
test("immediate acknowledgement, channel queues, global limit, cancellation and independent commands", async (t) => {
  const seen = [],
    gate = Promise.withResolvers(),
    first = ask("first"),
    second = ask("second"),
    third = ask("third", "b");
  const d = createDiscordInterface({
    client: client(),
    history: false,
    commands: { custom: () => seen.push("custom") },
    globalLimit: 2,
    agent: agent(async (r) => {
      seen.push(r.messages.at(-1).text);
      await gate.promise;
      return { text: "ok" };
    }),
  });
  t.after(() => d.close());
  const all = [first, second, third].map((s) => d.handle(s));
  assert.match(second.sent[0].content, /順番待ち/);
  await new Promise((resolve) => setImmediate(resolve));
  await d.handle({ ...ask("other"), commandName: "custom" });
  assert.deepEqual(seen, ["first", "third", "custom"]);
  await d.handle({
    ...ask("cancel", "a", { id: "second" }),
    commandName: "cancel",
  });
  gate.resolve();
  await Promise.all(all);
  assert.match(second.sent.at(-1).content, /キャンセル/);
  assert.equal(first.sent.at(-1).content, "ok");
});
test("temporary and ephemeral flags survive splitting without loading history or memory", async () => {
  const s = ask("question", "a", { temporary: true, ephemeral: true });
  let read = false;
  s.channel = {
    messages: {
      fetch() {
        read = true;
      },
    },
  };
  const d = createDiscordInterface({
    client: client(),
    agent: () => ({
      ...agent(async (r) => {
        assert.equal(r.tools.length, 0);
        return { text: "😀".repeat(2200) };
      })(),
      tools: [{ name: "memory" }],
    }),
  });
  await d.handle(s);
  await d.close();
  assert.equal(read, false);
  assert.ok(s.sent.length >= 4);
  for (const item of s.sent) {
    assert.ok(item.content.length <= 2000);
    assert.ok(item.content.startsWith("[一時チャット]"));
  }
  assert.equal(s.sent[0].flags, 64);
  assert.equal(s.sent.at(-1).flags, 64);
});
test("ordinary mentions filter temporary history, stream, and cap history Tool", async () => {
  const requests = [],
    messages = [],
    events = [];
  const s = {
    channelId: "a",
    id: "20",
    content: "<@42> hello",
    author: { id: "1" },
    guildId: "a",
    mentions: { users: new Set(["42"]) },
    channel: {
      messages: {
        async fetch({ before, limit }) {
          events.push([before, limit]);
          const result = new Map();
          for (let i = +before - 1; i > 0 && result.size < limit; i--)
            result.set(String(i), {
              id: String(i),
              author: { id: "2" },
              content: i === 19 ? "[一時チャット] secret" : "public" + i,
            });
          return result;
        },
      },
    },
    async reply(body) {
      messages.push(body.content);
      return { edit: (item) => messages.push(item.content) };
    },
  };
  const d = createDiscordInterface({
    client: client(),
    history: { additional: 2 },
    response: { stream: true, interval: 0 },
    agent: agent(async (r) => {
      requests.push(r);
      if (requests.length === 1)
        return {
          text: "",
          calls: [{ id: "more", name: "discord_history", args: { limit: 50 } }],
        };
      r.onText("partial");
      return { text: "complete" };
    }),
  });
  await d.handle(s);
  await d.close();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].messages.at(-1).text, "hello");
  assert.ok(!JSON.stringify(requests).includes("secret"));
  assert.equal(events.at(-1)[1], 2);
  assert.ok(messages.some((m) => m.includes("partial")));
  assert.equal(messages.at(-1), "complete");
});
test("direct tool command validates and authorizes without invoking a model", async () => {
  let calls = 0;
  const tool = {
    name: "test",
    description: "",
    parameters: { type: "object", required: ["value"] },
    execute() {
      calls++;
      return "ok";
    },
  };
  const s = { ...ask("tool"), deferReply: async () => {} };
  await assert.rejects(
    toolCommand(
      tool,
      () => ({}),
      () => ({}),
    )(s),
    /Invalid/,
  );
  await assert.rejects(
    toolCommand(
      tool,
      () => ({ value: 0 }),
      () => ({ authorize: () => false }),
    )(s),
    /denied/,
  );
  await toolCommand(
    tool,
    () => ({ value: 0 }),
    () => ({}),
  )(s);
  assert.equal(calls, 1);
  assert.equal(s.sent.length, 3);
  assert.equal(s.sent.at(-1).content, "ok");
});

test("discord.js client and slash definitions compose with SQLite notifications without a login or model call", async (t) => {
  const { Client } = await import("discord.js");
  const { sqlite } = await import("@hagent/storage-sqlite");
  const { commands, attach } = await import("../examples/discord.mjs");
  assert.deepEqual(
    commands.map((c) => c.name),
    ["ask", "cancel"],
  );
  const c = new Client({ intents: [] }),
    db = sqlite(":memory:"),
    sent = [];
  c.channels.fetch = async () => ({
    isSendable: () => true,
    send: async (payload) => sent.push(payload),
  });
  const bot = attach({
    client: c,
    db,
    userId: "me",
    channelId: "room",
    model: "mock",
    provider: { generate: () => assert.fail() },
  });
  t.after(async () => {
    await bot.close();
    db.close();
    await c.destroy();
  });
  bot.clock.schedule({ type: "notify", after: 0, data: "hello" });
  bot.clock.tick();
  await bot.clock.idle();
  assert.deepEqual(sent, [
    { content: "hello", allowedMentions: { parse: [] } },
  ]);
});

for (const mode of ["match", "unrelated", "failure", "cancel"]) {
  test(
    "reply lookup keeps FIFO and releases reservation on " + mode,
    { timeout: 3000 },
    async (t) => {
      const gate = Promise.withResolvers(),
        seen = [],
        sent = [];
      const bot = createDiscordInterface({
        client: client(),
        globalLimit: 1,
        history: false,
        agent: agent(async (r) => {
          seen.push(r.messages.at(-1).text);
          return { text: "ok" };
        }),
      });
      t.after(() => bot.close());
      const first = bot.handle({
        id: "first",
        author: { id: "me" },
        guildId: "g",
        channelId: "a",
        content: "first",
        reference: { channelId: "a", messageId: "prior" },
        mentions: { users: new Set() },
        fetchReference: () => gate.promise,
        reply: async (m) => {
          sent.push(m);
          return { edit: async () => {} };
        },
      });
      const next = ask("second");
      const second = bot.handle(next);
      assert.match(next.sent[0].content, /順番待ち/);
      await bot.handle(ask("other", "b"));
      assert.deepEqual(seen, ["other"]);
      if (mode === "cancel") {
        await bot.handle({
          ...ask("cancel", "a", { id: "first" }),
          commandName: "cancel",
        });
        await second;
      }
      if (mode === "failure") gate.reject(Error("missing"));
      else
        gate.resolve({ author: { id: mode === "unrelated" ? "other" : "42" } });
      await Promise.all([first, second]);
      assert.deepEqual(
        seen,
        mode === "match" ? ["other", "first", "second"] : ["other", "second"],
      );
      assert.equal(sent.length, mode === "match" ? 1 : 0);
    },
  );
}

test("direct command completes deferred errors without leaking details", async () => {
  for (const stage of ["args", "policy", "execute", "format", "empty"]) {
    const s = { ...ask("failure"), deferReply: async () => {} };
    const check = (at) => {
      if (stage === at) throw Error("private detail");
    };
    const cmd = toolCommand(
      {
        name: "test",
        description: "",
        parameters: { type: "object" },
        execute() {
          check("execute");
          return "text";
        },
      },
      () => {
        check("args");
        return {};
      },
      () => {
        check("policy");
        return {};
      },
      () => {
        check("format");
        return stage === "empty" ? "" : "ok";
      },
    );
    await assert.rejects(cmd(s));
    assert.equal(s.sent.length, 1);
    assert.ok(s.sent[0].content.trim());
    assert.doesNotMatch(s.sent[0].content, /private detail/);
    assert.deepEqual(s.sent[0].allowedMentions.parse, []);
  }
});

test("direct command splits long replies without breaking surrogate pairs", async () => {
  const s = { ...ask("split"), deferReply: async () => {} };
  const text = "x".repeat(1999) + "🐧" + "y".repeat(2000);
  await toolCommand(
    { name: "test", description: "", parameters: {}, execute: () => text },
    () => ({}),
    () => ({}),
  )(s);
  assert.equal(s.sent.length, 3);
  assert.equal(s.sent.map((p) => p.content).join(""), text);
  for (const p of s.sent) {
    assert.ok(p.content.length <= 2000 && p.content.isWellFormed());
    assert.deepEqual(p.allowedMentions.parse, []);
  }
});

test("Discord accepts host-selected memory independently of routing and command registration", async (t) => {
  const { memory, memoryContext } = await import("@hagent/memory");
  const { workspace } = await import("@hagent/instructions");
  const { managementCommands } = await import("@hagent/interface-discord");
  const ws = workspace({
    catalog: () => ({ models: [{ id: "mock", name: "Test" }], tools: [] }),
  });
  const view = memory({ ownerId: "internal", scope: "shared" });
  view.save("prior");
  let enabled = true;
  const errors = [],
    requests = [],
    calls = [];
  const bot = createDiscordInterface({
    client: client(),
    history: false,
    profile: () => ({
      userId: "internal",
      workspace: ws,
      authorize: () => true,
      once: { memory: enabled },
    }),
    memory(ctx) {
      calls.push(ctx.prompt);
      assert.equal(ctx.accountId, "internal");
      if (!ctx.ephemeral) return;
      return memoryContext(view, {
        recall: { limit: 1, score: () => 1 },
        capture: {
          async extract(answer) {
            assert.equal(ctx.source.sent.at(-1).content, answer);
            return ctx.prompt + " " + answer;
          },
          accept: () => true,
        },
      });
    },
    agent: agent(async (r) => {
      requests.push(r.messages.map((m) => m.text));
      return { text: "ok" };
    }),
    onError: (e) => errors.push(e),
  });
  t.after(() => bot.close());
  await bot.handle(ask("public"));
  await bot.handle(ask("private", "b", { ephemeral: true }));
  await bot.handle(
    ask("temporary", "b", { ephemeral: true, "no-context": true }),
  );
  enabled = false;
  await bot.handle(ask("disabled", "b", { ephemeral: true }));
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, ["public", "private"]);
  assert.match(requests[1][0], /prior/);
  assert.deepEqual(
    requests.map((m) => m.length),
    [1, 2, 1, 1],
  );
  assert.deepEqual(
    view.list().map((e) => e.text),
    ["prior", "private ok"],
  );
  assert.deepEqual(managementCommands({}).definitions, []);
  assert.deepEqual(
    managementCommands({ memory: () => "host" }).definitions[0].options.map(
      (o) => o.name,
    ),
    ["manage"],
  );
});

test("Discord does not run post-reply memory for failed model requests", async (t) => {
  let captures = 0;
  const bot = createDiscordInterface({
    client: client(),
    history: false,
    memory: () => ({
      async afterReply() {
        captures++;
      },
    }),
    agent: agent(async () => {
      throw Error("failure");
    }),
  });
  t.after(() => bot.close());
  await bot.handle(ask("q"));
  assert.equal(captures, 0);
});

test("Discord rechecks memory after asynchronous input and before each provider request", async (t) => {
  const { workspace } = await import("@hagent/instructions");
  const ws = workspace({
    catalog: () => ({ models: [{ id: "mock", name: "test" }], tools: [] }),
  });
  const disable = () =>
    ws.edit(
      "me",
      {
        kind: "defaults",
        revision: ws.read("me").state.revision,
        settings: { memory: false },
      },
      [],
    );
  const received = [],
    calls = [];
  const bot = createDiscordInterface({
    client: client(),
    history: false,
    profile: () => ({ workspace: ws, userId: "me", authorize: () => true }),
    async images() {
      await Promise.resolve();
      disable();
      return [];
    },
    memory() {
      calls.push("read");
      return { items: ["private"] };
    },
    agent: agent(async (r) => {
      received.push(r.messages.map((m) => m.text));
      return { text: "ok" };
    }),
  });
  t.after(() => bot.close());
  await bot.handle(ask("public"));
  assert.deepEqual(calls, []);
  assert.deepEqual(received, [["public"]]);
});

test("A changing host profile cannot disclose memory after input preparation", async (t) => {
  const { workspace } = await import("@hagent/instructions");
  const ws = workspace({
    catalog: () => ({ models: [{ id: "mock", name: "test" }], tools: [] }),
  });
  let allowed = true,
    read = false;
  const sent = [];
  const bot = createDiscordInterface({
    client: client(),
    history: false,
    profile: () => ({
      workspace: ws,
      userId: "me",
      authorize: () => true,
      once: { memory: allowed },
    }),
    async images() {
      allowed = false;
      return [];
    },
    memory() {
      read = true;
      return { items: ["private"] };
    },
    agent: agent(async (r) => {
      sent.push(r.messages.map((m) => m.text));
      return { text: "ok" };
    }),
  });
  t.after(() => bot.close());
  await bot.handle(ask("public"));
  assert.equal(read, false);
  assert.deepEqual(sent, [["public"]]);
});

test("revoked channel history never reaches the provider after a delayed fetch", async () => {
  const s = ask("question");
  let allowed = true,
    sent = 0;
  s.channel = {
    messages: {
      async fetch() {
        allowed = false;
        return new Map([
          ["m", { id: "m", author: { id: "me" }, content: "prior" }],
        ]);
      },
    },
  };
  const host = createDiscordInterface({
    client: client(),
    history: { canRead: () => allowed, initial: 1 },
    agent: agent(async () => {
      sent++;
      return { text: "reply" };
    }),
    onError: async () => {
      throw Error("report unavailable");
    },
  });
  await host.handle(s);
  await host.close();
  assert.equal(allowed, false);
  assert.equal(sent, 0);
});

test("a zero additional history budget hides the tool", async () => {
  for (const limit of ["characters", "additional", "perCall"]) {
    const source = ask("request");
    source.channel = { messages: { fetch: assert.fail } };
    let received;
    const bot = createDiscordInterface({
      client: client(),
      history: { initial: 0, [limit]: 0 },
      agent: agent(async ({ tools }) => {
        received = tools.map((tool) => tool.name);
        return { text: "ok" };
      }),
    });
    await bot.handle(source);
    await bot.close();
    assert.deepEqual(received, []);
  }
});

test("host-managed Discord intake authorizes once, isolates handlers and detaches", async () => {
  const { createDiscordRouter, discordAddress } = await import("@hagent/interface-discord");
  const c = client(), seen = [];
  const router = createDiscordRouter({
    client: c,
    allow: s => s.channelId === "a",
    command: s => seen.push(s.commandName),
    autocomplete: () => seen.push("complete"),
    message: async s => seen.push((await discordAddress(s, "42", { raw: true })).via),
    onError: () => seen.push("error"),
  });
  const message = { channelId: "a", author: {}, content: "<@!42>", mentions: { users: new Map() } };
  for (const m of [message, { ...message, author: {bot:true} }, { ...message, channelId: "b" }])
    c.emit("messageCreate", m);
  for (const name of ["ask","cancel","other"])
    c.emit("interactionCreate", { ...ask("q"), commandName: name, isChatInputCommand: () => true });
  c.emit("interactionCreate", { ...ask("q"), isChatInputCommand: () => false, isAutocomplete: () => true });
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(seen, ["ask", "cancel", "other", "complete", "raw_mention"]);
  router.close();
  assert.equal(c.listenerCount("messageCreate")+c.listenerCount("interactionCreate"),0);
  const reply = { ...message, content: "", reference: {messageId:"1",channelId:"b"}, fetchReference: async()=>({author:{id:"42"}}) };
  assert.equal((await discordAddress(reply,"42")).via, undefined);
  reply.reference.channelId="a";
  assert.equal((await discordAddress(reply,"42")).via, "reply");
  reply.fetchReference=async()=>{throw Error("gone");};
  assert.equal((await discordAddress(reply,"42")).replyLookupFailed,true);
});
