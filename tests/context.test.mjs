import test from "node:test";
import assert from "node:assert/strict";
import { session } from "@hagent/interface-cli";
import { serveWeb } from "@hagent/interface-web";
import { workspace } from "../packages/interface-web/dist/workspace.js";
import { sqlite } from "@hagent/storage-sqlite";
function agent(log) {
  return ({ temporary }) => ({
    model: "test",
    provider: {
      capabilities: { streaming: false, tools: false },
      async generate({ messages }) {
        const text = messages
          .filter((m) => m.role === "user")
          .map((m) => m.text);
        log.push({ text, temporary });
        if (text.at(-1) === "fail") throw Error("synthetic");
        return { text: "OK" };
      },
    },
  });
}
test("CLI forks and temporary sides isolate turns and rewind only completed history", async (t) => {
  const log = [],
    main = session({ agent: agent(log) });
  t.after(() => main.close());
  await main.submit("first");
  await main.submit("fail");
  await main.submit("second");
  assert.equal(main.completed, 2);
  const branch = main.branch(1),
    side = branch.side();
  t.after(() => branch.close());
  t.after(() => side.close());
  await side.submit("aside");
  assert.deepEqual(log.at(-1), { text: ["first", "aside"], temporary: true });
  await branch.submit("alternative");
  assert.deepEqual(log.at(-1).text, ["first", "alternative"]);
  assert.throws(() => main.rewind(3));
  main.rewind(1);
  await main.submit("new");
  assert.deepEqual(log.at(-1).text, ["first", "new"]);
  await main.clear();
  await main.submit("clean");
  assert.deepEqual(log.at(-1).text, ["clean"]);
});
test("model pins are per user, survive reopen and leave defaults intact", (t) => {
  const db = sqlite(":memory:");
  t.after(() => db.close());
  const catalog = () => ({
    models: [
      {
        id: "chat",
        name: "Chat",
        fields: {
          effort: { name: "Effort", type: "select", choices: ["low", "high"] },
        },
      },
    ],
    tools: [],
  });
  const options = { store: db.table("prefs"), catalog };
  let ws = workspace(options);
  const high = { model: "chat", values: { effort: "high" } },
    low = { model: "chat", values: { effort: "low" } },
    chat = { group: null, settings: high };
  assert.throws(() =>
    ws.edit(
      "u",
      { revision: 0, kind: "pin", settings: { ...low, tools: {} } },
      [],
    ),
  );
  ws.edit("u", { revision: 0, kind: "pin", settings: low }, []);
  ws = workspace(options);
  assert.equal(ws.resolve("u", chat).values.effort, "low");
  assert.equal(ws.resolve("u", chat, high).values.effort, "high");
  assert.equal(ws.resolve("v", chat).values.effort, "high");
  ws.edit("u", { revision: 1, kind: "pin", remove: true }, []);
  assert.equal(ws.resolve("u", chat).values.effort, "high");
});
test("Web rewind survives restart, rejects stale changes and never replays excluded turns", async (t) => {
  const log = [],
    store = new Map(),
    opts = { store, agent: agent(log) };
  let host = await serveWeb(opts);
  t.after(() => host.close());
  const post = (path, body) =>
    fetch(new URL(path, host.url), {
      method: "POST",
      headers: {
        authorization: "Bearer " + new URL(host.url).hash.slice(1),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const send = async (prompt, conversationId) =>
    (await post("/tasks", { prompt, conversationId })).json();
  const first = await send("first"),
    id = first.conversationId;
  await send("fail", id);
  const second = await send("second", id);
  const action = (action, lastTaskId = second.taskId) =>
    post("/history", { ...first, action, lastTaskId });
  assert.equal((await action("clear", first.taskId)).status, 409);
  const side = await (await action("side")).json();
  await send("aside", side.conversationId);
  assert.equal(store.has(side.conversationId), false);
  assert.deepEqual(log.at(-1), { temporary: true, text: ["first", "aside"] });
  const branch = await (await action("branch")).json();
  await send("new", branch.conversationId);
  assert.deepEqual(log.at(-1).text, ["first", "new"]);
  assert.equal((await action("rewind")).status, 200);
  await host.close();
  host = await serveWeb(opts);
  const next = await send("next", id);
  assert.deepEqual(log.at(-1).text, ["first", "next"]);
  assert.equal((await action("clear", next.taskId)).status, 200);
  await send("clean", id);
  assert.deepEqual(log.at(-1).text, ["clean"]);
  assert.equal(store.get(id).tasks.length, 5);
});
