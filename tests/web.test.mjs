import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveWeb } from "@hargeness/interface-web";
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
        if (check(chats)) return Array.from(chats.values());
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
