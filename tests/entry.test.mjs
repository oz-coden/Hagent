import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { preview } from "./web-fixture.mjs";
import { createAgent } from "hargeness";
import { demo, square } from "../apps/local/demo.mjs";
import { route, ok } from "./fixture.mjs";

test("local CLI uses the same pure tool and neutralizes terminal escapes", () => {
  const r = spawnSync(process.execPath, ["apps/local/main.mjs", "cli"], {
    encoding: "utf8",
    input: "/square 12\n\x1b[31mhello\n",
    env: { ...process.env, HARGENESS_PROVIDER: "demo" },
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /144/);
  assert.ok(!r.stdout.includes("\x1b"));
});
async function client({ web, token, origin }, agent) {
  await web.start({ agent, mode: "preview", session: "session" });
  let csrf = "";
  async function send(path, data, extra = {}) {
    const response = await fetch(origin + "/" + path, {
      headers: {
        origin,
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        "X-CSRF-Token": csrf,
        ...extra,
      },
      method: data ? "POST" : "GET",
      body: JSON.stringify(data),
    });
    return { status: response.status, ...(await response.json()) };
  }
  csrf = (await send("session", {})).csrf;
  return send;
}
test("preview rejects authority injection, bad origin, missing CSRF and changed replay", async (t) => {
  let views = true,
    count = 0;
  const ctx = await preview(async (_, action) => action !== "view" || views);
  const agent = createAgent({
    provider: {
      ...demo,
      request: async (...a) => {
        count++;
        return demo.request(...a);
      },
    },
    model: "demo",
    tools: [square],
  });
  const send = await client(ctx, agent);
  t.after(async () => {
    await ctx.web.close();
    await agent.close();
  });
  for (const header of [
    { Origin: "https://invalid.example" },
    { Authorization: "Bearer no" },
    { "X-CSRF-Token": "wrong" },
  ]) {
    assert.ok((await send("intents", {}, header)).status >= 400);
  }
  const { intent } = await send("intents", {});
  const data = { intent, text: "/square 12" };
  assert.equal(
    (await send("runs", { ...data, principal: "admin" })).status,
    400,
  );
  const results = await Promise.all([send("runs", data), send("runs", data)]);
  assert.ok(results[0].run);
  assert.equal(results[0].run, results[1].run);
  assert.equal((await send("runs", { intent, text: "changed" })).status, 409);
  assert.match((await send("runs/" + intent)).text, /144/);
  assert.equal(count, 2);
  views = false;
  assert.equal((await send("runs/" + intent)).status, 403);
});
test("server-side approval mocks bind a challenge to a live run and consume it once", async (t) => {
  const ctx = await preview(),
    decisions = [];
  const agent = createAgent(
    route(async (q, io) => {
      const decision = await ctx.web.approve(
        {
          ...ctx.who,
          intent: current,
          run: q.run,
          operation: "mock",
          revision: "1",
          planDigest: "example",
          plan: { tool: "mock" },
          expiresMs: Date.now() + ttl,
        },
        io.signal,
      );
      decisions.push(decision);
      return ok;
    }),
  );
  const send = await client(ctx, agent);
  t.after(async () => {
    await ctx.web.close();
    await agent.close();
  });
  let current,
    ttl = 5000;
  const issue = async () => {
    current = (await send("intents", {})).intent;
    await send("runs", { intent: current, text: "mock" });
    return (await send("runs/" + current)).approvals[0].challenge;
  };
  const challenge = await issue(),
    data = { challenge, choice: "approve" };
  const decide = () => send("runs/" + current + "/decision", data);
  assert.equal((await send("runs/wrong/decision", data)).status, 404);
  assert.equal((await decide()).status, 200);
  assert.equal((await decide()).status, 409);
  ttl = 200;
  const next = await issue();
  assert.equal((await decide()).status, 409);
  data.challenge = next;
  await delay(230);
  assert.equal((await decide()).status, 409);
  assert.deepEqual(decisions, ["allow", "deny"]);
  ttl = 5000;
  data.challenge = await issue();
  await send("runs/" + current + "/cancel", {});
  assert.equal((await decide()).status, 409);
});

test("preview checks history sources again on submission and before each send", async (t) => {
  const denied = new Set(),
    sizes = [];
  let revokeDuringTool;
  const ctx = await preview(
    async (_, action, id) => action !== "view" || !denied.has(id),
  );
  const agent = createAgent({
    model: "demo",
    provider: {
      ...demo,
      async request(q, io) {
        sizes.push(q.messages.length);
        return demo.request(q, io);
      },
    },
    tools: [
      {
        ...square,
        async invoke(x) {
          denied.add(revokeDuringTool);
          return square.invoke(x);
        },
      },
    ],
  });
  const send = await client(ctx, agent);
  t.after(async () => {
    await ctx.web.close();
    await agent.close();
  });
  async function submit(text) {
    const { intent } = await send("intents", {});
    assert.equal((await send("runs", { intent, text })).status, 200);
    return intent;
  }
  const first = await submit("first");
  await submit("second");
  denied.add(first);
  const third = await submit("fresh");
  assert.deepEqual(sizes, [1, 3, 1]);
  assert.equal((await send("runs/" + first)).status, 403);
  revokeDuringTool = third;
  const last = await submit("/square 9");
  assert.equal((await send("runs/" + last)).code, "revoked");
  assert.deepEqual(sizes, [1, 3, 1, 3]);
});
