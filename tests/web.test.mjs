import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { serveWeb } from "@hargeness/interface-web";
import { accounting, BudgetExceeded } from "@hargeness/accounting";
import { sqlite } from "@hargeness/storage-sqlite";
import { start } from "../examples/combined.mjs";

function pathFor(t) {
  const dir = mkdtempSync(join(tmpdir(), "hargeness-web-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "web.sqlite");
}

function client(host) {
  const url = new URL(host.url);
  const headers = {
    authorization: "Bearer " + url.hash.slice(1),
    "content-type": "application/json",
  };
  function request(path, body, extra = {}) {
    return fetch(url.origin + path, {
      headers: { ...headers, ...extra },
      signal: AbortSignal.timeout(5000),
      ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
    });
  }
  async function submit(prompt, conversationId) {
    const response = await request("/tasks", { prompt, conversationId });
    assert.equal(response.status, 202);
    return response.json();
  }
  async function waitFor(check) {
    const response = await request("/events");
    const chats = new Map();
    let rest = "";
    for await (const chunk of response.body.pipeThrough(
      new TextDecoderStream(),
    )) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        const event = JSON.parse(line);
        for (const c of event.conversations ?? []) chats.set(c.id, c);
        if (event.conversation)
          chats.set(event.conversation.id, event.conversation);
        if (check(chats, event)) return Array.from(chats.values());
      }
    }
    assert.fail("Disconnected");
  }
  return { request, submit, waitFor };
}
const capabilities = { streaming: true, tools: true };
const done = (chats) =>
  chats.size > 0 &&
  Array.from(chats.values()).every((c) =>
    c.tasks.every((t) => t.status === "completed"),
  );

test("Web alone: access checks, private metadata, explicit artifacts and independent tasks", async (t) => {
  const calls = [];
  const web = await serveWeb({
    agent({ prompt, publish }) {
      calls.push(prompt);
      return {
        model: "test",
        provider: {
          capabilities,
          async generate(req) {
            if (prompt === "pause") {
              await new Promise((_, reject) =>
                req.signal.addEventListener("abort", () =>
                  reject(req.signal.reason),
                ),
              );
            }
            assert.throws(() => publish("../secret", "invalid"));
            publish("binary.dat", Uint8Array.of(0, 255, 1));
            req.onUsage({ raw: { confidential: true } });
            req.onText("preliminary");
            return { text: "final", metadata: { confidential: true } };
          },
        },
      };
    },
  });
  t.after(() => web.close());
  const { request, submit, waitFor } = client(web);
  assert.equal(
    (await request("/events", undefined, { authorization: "" })).status,
    401,
  );
  assert.equal(
    (
      await request(
        "/tasks",
        { prompt: "x" },
        { origin: "https://example.org" },
      )
    ).status,
    403,
  );
  assert.equal(
    (await request("/tasks", { prompt: "x" }, { authorization: "wrong" }))
      .status,
    401,
  );
  assert.equal(
    (await request("/tasks", { prompt: "x" }, { "content-type": "text/plain" }))
      .status,
    415,
  );
  assert.equal((await request("/tasks", { prompt: "  " })).status, 400);
  assert.equal(
    (await request("/tasks", { prompt: "x", conversationId: "missing" }))
      .status,
    404,
  );
  const first = await submit("pause");
  const next = await submit("skip", first.conversationId);
  const other = await submit("ok");
  const snapshot = await waitFor(
    (c) => c.get(other.conversationId)?.tasks[0].status === "completed",
  );
  const task = snapshot.find((c) => c.id === other.conversationId).tasks[0];
  assert.equal(task.turns[0].text, "final");
  assert.doesNotMatch(
    JSON.stringify(snapshot),
    /confidential|preliminary|AP8B/,
  );
  const path =
    "/files/" +
    other.conversationId +
    "/" +
    task.id +
    "/" +
    task.artifacts[0].id;
  assert.equal(
    (await request(path, undefined, { authorization: "fake" })).status,
    401,
  );
  assert.equal(
    (await request(path.replace(other.conversationId, first.conversationId)))
      .status,
    404,
  );
  assert.deepEqual(
    new Uint8Array(await (await request(path)).arrayBuffer()),
    Uint8Array.of(0, 255, 1),
  );
  assert.equal((await request("/cancel", next)).status, 204);
  assert.equal((await request("/cancel", first)).status, 204);
  await waitFor((c) =>
    c.get(first.conversationId).tasks.every((t) => t.status === "cancelled"),
  );
  assert.equal((await request("/cancel", first)).status, 409);
  assert.deepEqual(calls, ["pause", "ok"]);
});

test("all extensions: restart retains signed history, memory Tool results, usage and host pricing", async (t) => {
  const path = pathFor(t);
  const provider = {
    capabilities,
    async generate(req) {
      req.onUsage({ inputTokens: 2, outputTokens: 1 });
      const last = req.messages.at(-1);
      if (last.role === "tool") return { text: "saved" };
      if (last.text === "remember")
        return {
          text: "",
          metadata: { signature: "private" },
          calls: [
            { name: "memory_save", args: { text: "blue" }, id: "remember" },
          ],
        };
      assert.equal(req.messages[1].metadata.signature, "private");
      assert.equal(req.messages[2].role, "tool");
      assert.equal(JSON.parse(req.messages[2].text).text, "blue");
      return { text: "continued" };
    },
  };
  const launch = () =>
    start({
      path,
      provider,
      model: "demo",
      price: (u) => u.inputTokens * 2 + u.outputTokens,
    });
  const host = await launch();
  const first = client(host);
  const { conversationId } = await first.submit("remember");
  const [chat] = await first.waitFor(done);
  assert.equal(chat.tasks[0].turns[0].tools[0].name, "memory_save");
  assert.doesNotMatch(JSON.stringify(chat), /signature/);
  await host.close();
  const again = await launch();
  t.after(() => again.close());
  const second = client(again);
  assert.equal(again.notes.search().length, 1);
  assert.equal(again.ledger.totals().cost, 10);
  await second.submit("continue", conversationId);
  const [restored] = await second.waitFor(done);
  assert.equal(restored.tasks[1].turns[0].text, "continued");
  assert.equal(again.notes.search().length, 1);
  assert.equal(again.ledger.totals("conversation:" + conversationId).tokens, 9);
  assert.equal(again.ledger.totals().cost, 15);
});

test("restore an abrupt-stop checkpoint without replaying running or queued work", async (t) => {
  const db = sqlite(pathFor(t));
  const store = db.table("conversations");
  let count = 0;
  const agent = ({ publish }) => ({
    model: "demo",
    provider: {
      capabilities,
      async generate({ signal }) {
        count++;
        publish("note.txt", "persisted");
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      },
    },
  });
  const host = await serveWeb({ agent, store });
  const api = client(host);
  const { conversationId } = await api.submit("first");
  await api.submit("queued", conversationId);
  const checkpoint = store.get(conversationId);
  assert.deepEqual(
    checkpoint.tasks.map((t) => t.status),
    ["running", "queued"],
  );
  await host.close();
  store.set(conversationId, checkpoint);
  const again = await serveWeb({ agent, store });
  t.after(async () => {
    await again.close();
    db.close();
  });
  const { waitFor, request } = client(again);
  const [c] = await waitFor((chats) =>
    chats.get(conversationId)?.tasks.every((t) => t.status === "interrupted"),
  );
  const task = c.tasks[0];
  const artifact = await request(
    "/files/" + conversationId + "/" + task.id + "/" + task.artifacts[0].id,
  );
  assert.equal(await artifact.text(), "persisted");
  assert.equal(count, 1);
  assert.equal(store.get(conversationId).tasks[0].status, "interrupted");
});

test("reject a future conversation before rewriting any checkpoint", async () => {
  const current = {
    id: "old",
    format: 1,
    tasks: [{ status: "running" }],
    history: [],
  };
  const store = new Map([
    ["old", current],
    ["unknown", { format: 2 }],
  ]);
  await assert.rejects(
    serveWeb({ store, agent: () => assert.fail() }),
    /Unsupported/,
  );
  assert.equal(current.tasks[0].status, "running");
});

test("queued and restarted requests see only completed runs, even after a tool effect", async (t) => {
  const path = pathFor(t);
  const inputs = [];
  const effects = [];
  const agent = ({ prompt, publish }) => ({
    model: "test",
    maxTurns: prompt === "limit" ? 1 : 3,
    tools: [
      {
        name: "mark",
        description: "mark",
        parameters: { type: "object" },
        execute() {
          effects.push(prompt);
          publish("mark.txt", prompt);
          return "written";
        },
      },
    ],
    provider: {
      capabilities,
      async generate({ messages, signal }) {
        inputs.push(messages);
        if (messages.at(-1).role === "tool") {
          if (prompt === "cancel") {
            await new Promise((_, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              }),
            );
          }
          if (prompt === "fail") throw new Error("offline");
          return { text: "saved" };
        }
        if (prompt === "queued" || prompt === "restart") return { text: "ok" };
        return {
          text: "",
          metadata: { signature: "signed" },
          calls: [{ id: prompt, name: "mark", args: {} }],
        };
      },
    },
  });
  let db = sqlite(path);
  const launch = () => serveWeb({ store: db.table("web"), agent });
  let web = await launch();
  t.after(async () => {
    await web.close();
    db.close();
  });
  const api = client(web);
  const { conversationId: id } = await api.submit("first");
  await api.waitFor(done);
  const committed = db.table("web").get(id).history;
  assert.equal(committed[1].metadata.signature, "signed");
  assert.equal(committed[2].id, "first");
  const cancel = await api.submit("cancel", id);
  await api.waitFor((c) => c.get(id).tasks[1].turns.length === 2);
  for (const prompt of ["fail", "limit", "queued"])
    await api.submit(prompt, id);
  assert.equal((await api.request("/cancel", cancel)).status, 204);
  await api.waitFor((c) => c.get(id).tasks.at(-1).status === "completed");
  for (const prompt of ["cancel", "fail", "limit", "queued"]) {
    const input = inputs.find(
      (m) => m.at(-1).role === "user" && m.at(-1).text === prompt,
    );
    assert.deepEqual(input, [...committed, { role: "user", text: prompt }]);
  }
  await web.close();
  db.close();
  db = sqlite(path);
  const { tasks, history } = db.table("web").get(id);
  assert.deepEqual(
    tasks.map((t) => t.status),
    ["completed", "cancelled", "failed", "limited", "completed"],
  );
  for (const task of tasks.slice(1, 4)) {
    assert.equal(task.turns[0].tools[0].output, "written");
    assert.equal(task.artifacts[0].name, "mark.txt");
  }
  assert.deepEqual(history, [
    ...committed,
    { role: "user", text: "queued" },
    { role: "assistant", text: "ok" },
  ]);
  // A format-1 checkpoint can already contain an unanswered turn. Keep the
  // signed turns on both sides, even if the partial turn ran a tool.
  db.table("web").set(id, {
    format: 1,
    id,
    tasks,
    history: [
      ...committed,
      { role: "user", text: "cancel" },
      {
        role: "assistant",
        text: "",
        calls: [{ name: "mark", id: "cancel", args: {} }],
      },
      { role: "tool", name: "mark", id: "cancel", text: "written" },
      { role: "user", text: "fail" },
      ...history.slice(committed.length),
    ],
  });
  web = await launch();
  const again = client(web);
  await again.submit("restart", id);
  await again.waitFor((c) => c.get(id).tasks.at(-1).status === "completed");
  assert.deepEqual(inputs.at(-1), [
    ...history,
    { role: "user", text: "restart" },
  ]);
  assert.deepEqual(effects, ["first", "cancel", "fail", "limit"]);
});

test("a budget refusal cannot enter the next period's model input", async (t) => {
  const ledger = accounting();
  const sent = [],
    errors = [];
  let key = "day1";
  const provider = ledger.wrap(
    {
      capabilities,
      async generate({ messages }) {
        sent.push(messages.map((m) => m.text));
        return { text: "ok" };
      },
    },
    () => ({ limits: [{ key, calls: 1 }] }),
  );
  const web = await serveWeb({
    agent: () => ({ model: "m", provider }),
    onError: (e) => errors.push(e),
  });
  t.after(() => web.close());
  const api = client(web);
  const { conversationId: id } = await api.submit("first");
  await api.submit("refused", id);
  await api.waitFor((c) => c.get(id).tasks[1].status === "failed");
  assert.ok(errors[0] instanceof BudgetExceeded);
  key = "day2";
  await api.submit("next", id);
  await api.waitFor((c) => c.get(id).tasks[2].status === "completed");
  assert.deepEqual(sent, [["first"], ["first", "ok", "next"]]);
  assert.equal(ledger.totals().calls, 2);
});

test("queue advances after a transient progress error only if the failed state is saved", async (t) => {
  for (const persistent of [false, true]) {
    const map = new Map(),
      started = [],
      errors = [];
    const gate = Promise.withResolvers();
    let failed = false;
    const web = await serveWeb({
      store: {
        values: () => map.values(),
        set(id, c) {
          const task = c.tasks[0];
          if (
            (!failed && task.turns[0]?.tools[0]?.output) ||
            (failed && persistent)
          ) {
            failed = true;
            throw new Error("storage");
          }
          map.set(id, c);
        },
      },
      onError: (e) => errors.push(e.message),
      agent: ({ prompt }) => ({
        model: "test",
        tools: [
          {
            name: "mark",
            description: "mark",
            parameters: { type: "object" },
            execute: () => "written",
          },
        ],
        provider: {
          capabilities,
          async generate({ messages }) {
            started.push(messages.map((m) => m.text));
            if (prompt === "next") return { text: "ok" };
            await gate.promise;
            return { text: "", calls: [{ id: "1", name: "mark", args: {} }] };
          },
        },
      }),
    });
    t.after(() => {
      gate.resolve();
      return web.close();
    });
    const api = client(web);
    const { conversationId: id } = await api.submit("first");
    await api.submit("next", id);
    gate.resolve();
    if (persistent) {
      await api.waitFor(
        (_, event) => event.closed || event.error === "storage",
      );
      assert.deepEqual(started, [["first"]]);
      assert.equal(map.get(id).tasks[1].status, "queued");
    } else {
      await api.waitFor((c) => c.get(id).tasks[1].status === "completed");
      assert.deepEqual(
        map.get(id).tasks.map((t) => t.status),
        ["failed", "completed"],
      );
      assert.deepEqual(started, [["first"], ["next"]]);
    }
    assert.equal(errors[0], "storage");
  }
});

test(
  "Ubuntu Web example uses Responses, an explicit project and real Shell without passing the API key",
  { timeout: 15000 },
  async (t) => {
    const cwd = dirname(pathFor(t));
    const requests = [];
    const server = createServer(async (req, res) => {
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      const output =
        requests.length === 1
          ? [
              {
                type: "function_call",
                call_id: "check",
                name: "shell",
                arguments: JSON.stringify({
                  command:
                    'test -z "$OPENAI_API_KEY" && echo verified > result.txt && cat result.txt',
                }),
              },
            ]
          : [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "done" }],
              },
            ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        "data: " +
          JSON.stringify({
            type: "response.completed",
            response: { status: "completed", output },
          }) +
          "\n\n",
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const child = spawn(
      process.execPath,
      [
        "--import",
        "./tests/loopback.mjs",
        "examples/web-develop.mjs",
        "--port",
        "0",
        "--model",
        "offline",
        "--cwd",
        cwd,
      ],
      {
        env: {
          PATH: process.env.PATH,
          OPENAI_API_KEY: "fake",
          TEST_PROVIDER: "openai-responses",
          TEST_PORT: String(server.address().port),
        },
        timeout: 12000,
      },
    );
    t.after(() => child.kill());
    const lines = createInterface({ input: child.stdout });
    const { value: url } = await lines[Symbol.asyncIterator]().next();
    assert.ok(url?.startsWith("http://127.0.0.1:"));
    const api = client({ url });
    await api.submit("test");
    const [chat] = await api.waitFor(done);
    assert.equal(chat.tasks[0].turns.at(-1).text, "done");
    assert.equal(requests[0].model, "offline");
    assert.deepEqual(
      requests[0].tools.map((t) => t.name),
      ["shell"],
    );
    const result = requests[1].input.at(-1);
    assert.equal(result.call_id, "check");
    assert.equal(JSON.parse(result.output).code, 0);
    assert.equal(readFileSync(join(cwd, "result.txt"), "utf8"), "verified\n");
    const closed = once(child, "close");
    child.kill("SIGTERM");
    assert.deepEqual(await closed, [0, null]);
  },
);

test("persistent scheduled turn resumes once after restart, manual steering replaces the timer", async (t) => {
  const db = sqlite(pathFor(t)),
    store = db.table("web");
  const seen = [],
    delays = [400, 60000];
  const options = {
    store,
    turnLimits: () => ({ maxResumes: 1, maxRequests: 2 }),
    agent: ({ resumeData }) => ({
      model: "offline",
      vision: () => "vision",
      provider: {
        capabilities: { streaming: false, tools: true },
        async generate({ messages, model }) {
          assert.equal(
            model,
            messages.some((m) => m.images?.length) ? "vision" : "offline",
          );
          const prompt = messages.at(-1).text;
          seen.push(prompt);
          if (prompt === "start")
            return {
              text: "",
              calls: [
                {
                  name: "schedule_resume",
                  id: "wake",
                  args: {
                    after: delays.shift(),
                    instruction: "check",
                    data: { ci: 12 },
                  },
                },
              ],
            };
          if (prompt === "check") assert.deepEqual(resumeData, { ci: 12 });
          return { text: "done" };
        },
      },
    }),
  };
  let web = await serveWeb(options);
  t.after(async () => {
    await web.close();
    db.close();
  });
  let api = client(web);
  const first = await (
    await api.request("/tasks", {
      prompt: "start",
      images: [{ name: "ci.png", mimeType: "image/png", data: "YWJj" }],
    })
  ).json();
  await api.waitFor(
    (chats) => chats.get(first.conversationId).tasks[0].status === "waiting",
  );
  await web.close();
  web = await serveWeb(options);
  api = client(web);
  await api.waitFor(
    (chats) => chats.get(first.conversationId).tasks[0].status === "completed",
  );
  const second = await api.submit("start");
  await api.waitFor(
    (chats) => chats.get(second.conversationId).tasks[0].status === "waiting",
  );
  const r = await api.request("/tasks", {
    prompt: "now",
    conversationId: second.conversationId,
    follow: true,
  });
  assert.deepEqual(await r.json(), second);
  await api.waitFor(
    (chats) => chats.get(second.conversationId).tasks[0].status === "completed",
  );
  assert.deepEqual(seen, ["start", "check", "start", "now"]);
  await web.close();
  web = await serveWeb(options);
  api = client(web);
  assert.deepEqual(
    store.get(first.conversationId).history.map((m) => m.role),
    ["user", "assistant", "tool", "user", "assistant"],
  );
  assert.deepEqual(seen, ["start", "check", "start", "now"]);
});

test("temporary web requests respect the host turn budget", async (t) => {
  let calls = 0;
  const web = await serveWeb({
    turnLimits: () => ({ maxRequests: 0, maxResumes: 2 }),
    agent: () => ({
      model: "demo",
      provider: {
        capabilities,
        async generate() {
          calls++;
          return { text: "ok" };
        },
      },
    }),
  });
  t.after(() => web.close());
  const api = client(web);
  const res = await api.request("/tasks", { prompt: "test", temporary: true });
  assert.equal(res.status, 202);
  const { conversationId: id } = await res.json();
  const chats = await api.waitFor((map) =>
    ["completed", "failed", "limited"].includes(map.get(id)?.tasks[0]?.status),
  );
  assert.equal(chats.find((c) => c.id === id).tasks[0].status, "limited");
  assert.equal(calls, 0);
});
