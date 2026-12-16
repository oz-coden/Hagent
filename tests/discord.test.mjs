import { EventEmitter } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import {
  createDiscordInterface,
  discordExcerpts,
  managementCommands,
  toolCommand,
} from "@hagent/interface-discord";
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

function mention(id, text, author = "me", channelId = "a") {
  return {
    id,
    guildId: "g",
    channelId,
    content: "<@42> " + text,
    author: { id: author },
    mentions: { users: new Set(["42"]) },
    async reply() {
      return { async edit() {} };
    },
  };
}

test("Discord excerpts require consent, separate public sources and never capture slash input", async (t) => {
  const { sqlite } = await import("@hagent/storage-sqlite");
  const db = sqlite(":memory:");
  t.after(() => db.close());
  const requests = [],
    selected = [],
    errors = [];
  let read = true;
  const excerpts = discordExcerpts({
    store: db.table("quotes"),
    allow: (_, op) => op === "save" || read,
    select(text) {
      selected.push(text);
      if (text === "throw") throw Error("optional extractor failed");
      return text === "invent" ? "fabricated" : text;
    },
  });
  const { commands, definitions } = managementCommands({
    excerpts,
    memory: () => "manual",
  });
  assert.equal(definitions[0].options.length, 5);
  async function command(sub, confirm = false) {
    const s = ask("cmd");
    s.commandName = "memory";
    s.options.getSubcommand = () => sub;
    s.options.getBoolean = () => confirm;
    s.deferReply = s.reply;
    await commands.memory(s);
    assert.equal(s.sent[0].flags, 64);
    return s.sent.at(-1).content;
  }
  const bot = createDiscordInterface({
    client: client(),
    history: false,
    excerpts,
    onError: (e) => errors.push(e),
    agent: agent(async (r) => {
      requests.push(JSON.stringify(r.messages.slice(0, -1)));
      return { text: "ok" };
    }),
  });
  t.after(() => bot.close());
  const send = async (s) => {
    s.guildId ??= "g";
    await bot.handle(s);
    return requests.at(-1);
  };
  await send(mention("1", "no consent"));
  assert.equal(selected.length, 0);
  assert.equal(await command("manage"), "manual");
  await command("optin");
  await send(mention("2", "TypeScript が好き"));
  await send(mention("3", "TypeScript が好き"));
  await send(mention("4", "invent"));
  await send(mention("5", "throw"));
  assert.equal(errors.length, 1);
  assert.match(await command("status"), /有効 · 1 件/);
  assert.match(await send(ask("TypeScript")), /が好き/);
  for (const source of [
    ask("TypeScript", "b"),
    { ...ask("TypeScript"), user: { id: "other" } },
    { ...ask("TypeScript"), guildId: "other" },
    ask("TypeScript", "a", { ephemeral: true }),
    ask("TypeScript", "a", { "no-context": true }),
    ask("unrelated"),
  ])
    assert.equal(await send(source), "[]");
  assert.equal(selected.length, 4);
  read = false;
  assert.equal(await send(ask("TypeScript")), "[]");
  read = true;
  assert.match(await command("optout"), /無効 · 1 件/);
  assert.equal(await send(mention("6", "TypeScript")), "[]");
  await command("forgetme", false);
  assert.equal(excerpts.list("me").length, 1);
  assert.match(await command("forgetme", true), /無効 · 0 件/);
});

test("In-flight extraction cannot resurrect forgotten data or outlive a revoked permission", async () => {
  for (const reason of ["forget", "disable", "revoke", "abort"]) {
    const gate = Promise.withResolvers(),
      controller = new AbortController();
    let allowed = true;
    const excerpts = discordExcerpts({
      store: new Map(),
      allow: () => allowed,
      select: () => gate.promise,
    });
    excerpts.setEnabled("me", true);
    const ctx = {
      userId: "me",
      channelId: "a",
      prompt: "private",
      source: mention("7", "private"),
      signal: controller.signal,
    };
    assert.equal(
      excerpts.prepare({ ...ctx, settings: { memory: false } }),
      undefined,
    );
    const done = excerpts.prepare(ctx).capture(() => true);
    if (reason === "forget") excerpts.forget("me");
    if (reason === "disable") excerpts.setEnabled("me", false);
    if (reason === "revoke") allowed = false;
    if (reason === "abort") controller.abort();
    if (!excerpts.enabled("me")) excerpts.setEnabled("me", true);
    gate.resolve("private");
    await done;
    assert.deepEqual(excerpts.list("me"), []);
  }
});

test("Excerpt model receives only the current prompt and cannot invent a quote", async (t) => {
  const { excerptOptions } = await import("../examples/discord-excerpts.mjs");
  const { sqlite } = await import("@hagent/storage-sqlite");
  const db = sqlite(":memory:");
  t.after(() => db.close());
  const replies = [
    '"実装例はTypeScriptが好きです。"',
    '"invented"',
    "null",
    "broken",
  ];
  const seen = [];
  const { excerpts } = excerptOptions({
    db,
    model: "selector",
    allow: () => true,
    provider: agent(async (r) => {
      seen.push([r.model, r.messages.map((m) => m.text), r.tools.length]);
      return { text: replies.shift() };
    })().provider,
  });
  excerpts.setEnabled("me", true);
  for (const prompt of [
    "こんにちは。実装例はTypeScriptが好きです。",
    "two",
    "three",
    "four",
  ]) {
    const ctx = {
      userId: "me",
      channelId: "a",
      prompt,
      source: mention(prompt, prompt),
      signal: new AbortController().signal,
    };
    await excerpts.prepare(ctx).capture(() => true);
  }
  assert.deepEqual(seen[1], ["selector", ["two"], 0]);
  assert.deepEqual(
    excerpts.list("me").map((e) => e.text),
    ["実装例はTypeScriptが好きです。"],
  );
});
