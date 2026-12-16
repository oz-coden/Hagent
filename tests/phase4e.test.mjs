import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "discord.js";
import { sqlite } from "@hargeness/storage-sqlite";
import {
  createDiscordInterface,
  toolCommand,
} from "@hargeness/interface-discord";
import { fixture } from "./forecast-host.mjs";
function database(t) {
  const dir = mkdtempSync(join(tmpdir(), "forecast-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "db");
}
test("forecast through WeatherAPI, OpenRouter and a Discord sender: no duplicate on restart", async (t) => {
  const path = database(t);
  const sent = [];
  const client = new Client({ intents: [] });
  client.channels.fetch = async (channel) => ({
    send: async (payload) => sent.push({ channel, payload }),
  });
  t.after(() => client.destroy());
  const send = async (channel, payload) =>
    (await client.channels.fetch(channel)).send(payload);
  let id;
  for (const [time, rain, day, expected] of [
    [10, 5, "2026-12-16", 0],
    [20, 90, "2026-12-16", 1],
    [30, 90, "2026-12-16", 0],
    [40, 90, "2026-12-17", 1],
  ]) {
    const db = sqlite(path);
    let at = time - 10;
    const host = fixture({ db, now: () => at, send, rain, day });
    id ??= host.add();
    at = time;
    host.clock.tick(true);
    await host.clock.idle();
    const last = host.clock.history(id).at(-1);
    assert.equal(last.status, "completed", last.error);
    assert.equal(last.output, !!expected);
    assert.deepEqual(host.stats(), { queries: 1, models: expected });
    assert.equal(host.budget.balances()[0].used, sent.length);
    assert.deepEqual(
      host.receipts.values().map((v) => v.status),
      sent.map(() => "sent"),
    );
    await host.clock.stop();
    db.close();
  }
  assert.equal(sent.length, 2);
  for (const row of sent)
    assert.deepEqual(row, {
      channel: "room",
      payload: { content: "Rain @everyone", allowedMentions: { parse: [] } },
    });
});
test("abrupt process death during send keeps unknown delivery and interrupts the occurrence", async (t) => {
  const path = database(t);
  const child = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("./forecast-host.mjs", import.meta.url)),
      "crash-at-send",
      path,
    ],
    { timeout: 12000 },
  );
  assert.ifError(child.error);
  assert.equal(child.signal, "SIGKILL", String(child.stderr));
  const db = sqlite(path);
  t.after(() => db.close());
  let sent = 0;
  const host = fixture({ db, now: () => 20, send: () => sent++ });
  const id = host.clock.list()[0].id;
  assert.equal(host.clock.history(id)[0].status, "interrupted");
  host.clock.tick(true);
  await host.clock.idle();
  assert.equal(host.receipts.values()[0].status, "unknown");
  assert.equal(host.stats().models, 0);
  assert.equal(sent, 0);
  assert.match(host.clock.history(id).at(-1).error, /check receipt/);
  assert.equal(host.budget.balances()[0].used, 1);
  await host.clock.stop();
});
test("quota and late revocation block delivery; ambiguous Discord failure is not retried", async () => {
  for (const fault of ["quota", "revoke", "network"]) {
    const db = sqlite(":memory:");
    let time = 0,
      auth = 0,
      sent = 0;
    const host = fixture({
      db,
      now: () => time,
      modelLimit: fault === "quota" ? 0 : 5,
      allow: (route, method) =>
        route.owner === "me" &&
        (fault !== "revoke" || method !== "notify" || ++auth === 1),
      send: () => {
        sent++;
        throw Error("private transport error");
      },
    });
    const id = host.add();
    time = 10;
    host.clock.tick();
    await host.clock.idle();
    assert.equal(host.clock.history(id)[0].status, "failed");
    assert.equal(host.stats().models, fault === "quota" ? 0 : 1);
    assert.equal(db.table("forecast-state").values().length, 0);
    assert.equal(sent, fault === "network" ? 1 : 0);
    if (fault === "network") {
      time = 20;
      host.clock.tick();
      await host.clock.idle();
      assert.equal(sent, 1);
      assert.equal(host.stats().models, 1);
      assert.equal(host.receipts.values()[0].status, "unknown");
      assert.doesNotMatch(
        JSON.stringify(host.clock.history(id)),
        /private transport/,
      );
    }
    await host.clock.stop();
    db.close();
  }
});
test("Discord slash weather uses a typed Tool directly, without an agent request", async (t) => {
  const db = sqlite(":memory:"),
    client = new Client({ intents: [] });
  const host = fixture({ db, send: assert.fail });
  const commands = {
    weather: toolCommand(
      host.tool,
      () => ({ location: "Yokohama" }),
      (s) => ({ authorize: () => s.user.id === "me" }),
      (w) => w.location + " " + w.forecast[0].chanceOfRain + "%",
    ),
  };
  const bot = createDiscordInterface({ client, commands, agent: assert.fail });
  t.after(async () => {
    await bot.close();
    await host.clock.stop();
    client.destroy();
    db.close();
  });
  const replies = [];
  const request = {
    commandName: "weather",
    user: { id: "me" },
    deferReply: async () => {},
    editReply: async (body) => replies.push(body),
  };
  await bot.handle(request);
  assert.deepEqual(replies, [
    { content: "Yokohama 90%", allowedMentions: { parse: [] } },
  ]);
  await assert.rejects(
    bot.handle({ ...request, user: { id: "other" } }),
    /denied/,
  );
  assert.deepEqual(host.stats(), { queries: 1, models: 0 });
});

import { Readable } from "node:stream";
import { createBudget } from "@hargeness/accounting";
import { tavily, exa } from "@hargeness/tool-web-search";
import { webTools } from "../examples/web-tools.mjs";

test("Discord ask: one search tool, quota, failover, cache, scoped page and temporary chat", async (t) => {
  const client = new Client({ intents: [] });
  const url = "https://example.org/news";
  const budget = createBudget(
    ["tavily", "exa"].map((key) => ({
      key,
      limit: 1,
      unit: "calls",
      mode: "reserve",
    })),
  );
  const apiKey = "fixture";
  const services = [
    tavily({
      apiKey,
      fetch: async () =>
        new Response(null, { status: 429, headers: { "retry-after": "30" } }),
    }),
    exa({
      apiKey,
      fetch: async () =>
        Response.json({
          results: [{ url, title: "News", highlights: ["summary"] }],
        }),
    }),
  ];
  let downloads = 0;
  const tools = webTools({
    scope: "owner:room",
    services,
    budget,
    authorize: () => true,
    transport: {
      resolve: async () => ["8.8.8.8"],
      request: async () => {
        downloads++;
        return Object.assign(
          Readable.from([Buffer.from("<main><p>confirmed</p></main>")]),
          { headers: { "content-type": "text/html" }, statusCode: 200 },
        );
      },
    },
  });
  const errors = [];
  const bot = createDiscordInterface({
    client,
    history: false,
    onError: (e) => errors.push(e),
    allow: (ctx) => ctx.userId === "me" && ctx.channelId === "room",
    agent: (ctx) => ({
      model: "fixture",
      maxTurns: 5,
      maxCalls: 4,
      toolErrors: "return",
      tools,
      provider: {
        capabilities: { streaming: false, tools: true },
        async generate(request) {
          if (ctx.temporary) {
            assert.deepEqual(request.tools, []);
            return { text: "private" };
          }
          assert.deepEqual(
            request.tools.map((x) => x.name),
            ["web_search", "get_web_page"],
          );
          const results = request.messages
            .filter((m) => m.role === "tool")
            .map((m) => JSON.parse(m.text));
          const i = results.length;
          const call = (name, args) => ({
            text: "",
            calls: [{ id: String(i), name, args }],
          });
          if (i === 0) return call("get_web_page", { url });
          assert.equal(results[0].error.code, "DENIED");
          if (i <= 2) return call("web_search", { query: "news" });
          assert.equal(results[1].source, "exa");
          assert.deepEqual(results[1], results[2]);
          if (i === 3)
            return call("get_web_page", { url: results[2].results[0].url });
          return { text: results[3].content };
        },
      },
    }),
  });
  t.after(async () => {
    await bot.close();
    client.destroy();
  });
  const replies = [];
  for (const temporary of [false, true]) {
    await bot.handle({
      commandName: "ask",
      channelId: "room",
      id: String(temporary),
      user: { id: "me" },
      options: {
        getString: () => "news",
        getBoolean: (k) => temporary && k === "no-context",
      },
      reply: async () => {},
      editReply: async (m) => replies.push(m.content),
    });
  }
  assert.deepEqual(errors, []);
  assert.equal(replies.at(-1), "[一時チャット] private");
  assert.ok(replies.includes("1 confirmed"));
  assert.equal(downloads, 1);
  assert.deepEqual(
    budget.balances().map((b) => b.used),
    [1, 1],
  );
});

import { legacyCurrentWeather } from "../examples/weather-compat.mjs";
import { invokeTool } from "@hargeness/core";
test("legacy weather mapping preserves typed forecast and exposes current conditions", async (t) => {
  const db = sqlite(":memory:");
  const h = fixture({ db, send: assert.fail });
  t.after(async () => {
    await h.clock.stop();
    db.close();
  });
  const data = await invokeTool(legacyCurrentWeather(h.tool), {
    location: "Yokohama",
  });
  assert.deepEqual(data.current, {
    condition: "rain",
    temp_c: 9,
    humidity: 70,
  });
  assert.equal(data.forecast[0].chanceOfRain, 90);
});
