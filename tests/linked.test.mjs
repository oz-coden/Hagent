import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { identity, accountLinks } from "@hagent/identity";
import { workspace, instructions } from "@hagent/instructions";
import {
  createDiscordInterface,
  discordScopes,
  managementCommands,
} from "@hagent/interface-discord";
import { session } from "@hagent/interface-cli";
import { webAdmin, serveWeb } from "@hagent/interface-web";
import { sqlite } from "@hagent/storage-sqlite";
function interaction(commandName, subcommand, args = {}, id = "42") {
  const sent = [];
  return {
    sent,
    id: "request",
    commandName,
    user: { id },
    channelId: "123",
    options: {
      getSubcommand: () => subcommand,
      getBoolean: () => false,
      getString: (k) => args[k] ?? null,
    },
    reply: (r) => sent.push(r),
    deferReply: (r) => sent.push(r),
    editReply: (r) => sent.push(r),
    followUp: (r) => sent.push(r),
  };
}
test("external verification is short lived, single use and bound to both identities", async (t) => {
  const accounts = identity({ pepper: randomBytes(32) });
  const owner = await accounts.setup("owner", "example-owner");
  const user = await accounts.create(owner.id, "sam", "example-sam");
  let now = 0;
  const links = accountLinks(
    accounts,
    "discord",
    () => true,
    () => now,
  );
  t.after(() => links.close());
  const old = links.issue(user.id, "42");
  now = 300000;
  assert.throws(() => links.redeem("42", old));
  const replaced = links.issue(user.id, "42"),
    code = links.issue(user.id, "42");
  assert.throws(() => links.redeem("42", replaced));
  assert.throws(() => links.redeem("43", code));
  links.redeem("42", code);
  assert.equal(accounts.resolve("discord", "42").id, user.id);
  links.unlink(user.id, "42");
  assert.throws(() => links.redeem("42", code));
  const pending = links.issue(user.id, "42");
  accounts.setEnabled(owner.id, user.id, false);
  accounts.setEnabled(owner.id, user.id, true);
  assert.throws(() => links.redeem("42", pending));
});
test("authenticated Web, Discord commands and CLI share a live workspace without copying", async (t) => {
  const db = sqlite(":memory:");
  t.after(() => db.close());
  const accounts = identity({ pepper: randomBytes(32) });
  const owner = await accounts.setup("owner", "example-owner");
  const links = accountLinks(accounts, "discord", () => true);
  const ws = workspace({
    store: db.table("preferences"),
    catalog: () => ({
      models: [
        { id: "chat", name: "Chat" },
        { id: "work", name: "Work" },
      ],
      tools: [],
    }),
  });
  const log = [];
  const agent = (ctx) => ({
    system: "host",
    model: "none",
    provider: {
      capabilities: { streaming: false, tools: false },
      async generate({ model, system }) {
        log.push([model, system, ctx.accountId ?? ctx.userId]);
        return { text: "done" };
      },
    },
  });
  const server = instructions("server");
  let permit = true;
  const host = await serveWeb({
    auth: webAdmin(accounts, { canUse: () => true }),
    agent,
    workspace: ws,
    discord: {
      links,
      targets: async () => [{ id: "guild", name: "Group" }],
      open: async (_, target) =>
        target === "guild" && permit ? server : undefined,
    },
  });
  t.after(() => host.close());
  let token;
  const post = (path, body) =>
    fetch(new URL(path, host.url), {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        origin: new URL(host.url).origin,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  token = (
    await (
      await post("/login", { name: "owner", password: "example-owner" })
    ).json()
  ).token;
  const { code } = await (
    await post("/discord", { action: "issue", discordId: "42" })
  ).json();
  const profile = (s) => {
    const id = accounts.resolve("discord", s.user.id)?.id;
    if (id)
      return {
        workspace: ws,
        userId: id,
        authorize: (uid) => accounts.resolve("discord", s.user.id)?.id === uid,
      };
  };
  const { definitions, commands } = managementCommands({
    links,
    profile,
    usage: () => "private",
    memory: () => "private",
    instructions: (s, target) => {
      const p = profile(s);
      if (p && target === "personal") return ws.personal(p.userId);
      if (p && target === "server" && permit) return server;
    },
  });
  assert.equal(definitions.length, 6);
  const discord = createDiscordInterface({
    client: new EventEmitter(),
    commands,
    profile: (ctx) => profile(ctx.source),
    agent,
    history: false,
  });
  t.after(() => discord.close());
  async function invoke(name, sub, args) {
    const event = interaction(name, sub, args);
    await discord.handle(event);
    assert.equal(event.sent[0].flags, 64);
    return event.sent.at(-1).content;
  }
  await invoke("account", "link", { code });
  await invoke("instruction", "add", { title: "short", text: "brief" });
  const item = ws.read(owner.id).state.instructions[0];
  assert.equal(item.text, "brief");
  await invoke("model", "select", { id: "work" });
  const cli = session({
    profile: { workspace: ws, userId: owner.id, authorize: () => true },
    agent,
  });
  t.after(() => cli.close());
  await cli.submit("one");
  assert.deepEqual(log.at(-1), ["work", "host\n\nbrief", owner.id]);
  assert.equal(
    (
      await post("/workspace", {
        revision: 2,
        kind: "instruction",
        ...item,
        text: "updated",
      })
    ).status,
    204,
  );
  assert.match(await invoke("instruction", "list", {}), /updated/);
  await discord.handle(interaction("ask", "", { prompt: "hello" }));
  assert.deepEqual(log.at(-1), ["work", "host\n\nupdated", owner.id]);
  await post("/tasks", { prompt: "test" });
  assert.deepEqual(log.at(-1), ["work", "host\n\nupdated", owner.id]);
  assert.equal(
    (
      await post("/discord", {
        action: "add",
        target: "guild",
        text: "server only",
      })
    ).status,
    200,
  );
  assert.equal(server.list()[0].text, "server only");
  permit = false;
  assert.equal(
    (await post("/discord", { action: "list", target: "guild" })).status,
    403,
  );
  assert.equal(
    (await post("/discord", { action: "unlink", discordId: "42" })).status,
    200,
  );
  const before = log.length;
  await discord.handle(interaction("ask", "", { prompt: "no access" }));
  assert.equal(log.length, before);
  assert.doesNotMatch(await invoke("instruction", "list", {}), /updated/);
  links.close();
});
test("thread and parent have different IDs and inherit no other guild", () => {
  const thread = discordScopes({
    guildId: "g",
    channelId: "t",
    channel: { isThread: () => true, parentId: "p" },
    author: { id: "a" },
  });
  const parent = discordScopes({
    guildId: "g",
    channelId: "p",
    author: { id: "a" },
  });
  assert.equal(thread.channel, parent.channel);
  assert.notEqual(thread.thread, parent.channel);
  assert.equal(discordScopes({ author: { id: "a" } }).server, undefined);
});
