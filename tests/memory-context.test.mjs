import test from "node:test";
import assert from "node:assert/strict";
import { memory, memoryContext } from "@hagent/memory";

test("Host ranking sees only authorized active entries and sets its own limit", () => {
  const store = new Map();
  const view = memory({ ownerId: "u", scope: "project" }, store);
  for (let n = 1; n <= 105; n++) view.save(String(n));
  memory({ ownerId: "v", scope: "project" }, store).save("foreign");
  memory({ ownerId: "u", scope: "other" }, store).save("hidden");
  view.setEnabled(view.save("disabled").id, false);
  const score = ({ text }) => {
    assert.ok(Number.isFinite(Number(text)));
    return Number(text);
  };
  const recall = (limit) =>
    memoryContext(view, { recall: { limit, score } }).items;
  assert.deepEqual(recall(1), ["105"]);
  assert.deepEqual(recall(5), ["105", "104", "103", "102", "101"]);
  assert.equal(recall(200).length, 105);
  assert.deepEqual(
    memoryContext(view, { recall: { limit: 0, score: assert.fail } }).items,
    [],
  );
  assert.deepEqual(memoryContext(view, {}), { items: [] });
  for (const n of [-1, NaN, 0.5, Infinity]) assert.throws(() => recall(n));
});

test("Host can reject stale extraction, deny access or cancel while extraction runs", async () => {
  for (const reason of ["forget", "revoke", "abort", "accept"]) {
    const view = memory({ scope: "personal" });
    const controller = new AbortController();
    let current = true,
      revision = 0;
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const prepared = memoryContext(view, {
      capture: {
        async extract() {
          started.resolve();
          return pending.promise;
        },
        accept: () => revision === 0,
      },
    });
    const done = prepared.afterReply(
      "result",
      controller.signal,
      async () => current,
    );
    await started.promise;
    if (reason === "forget") revision++;
    if (reason === "revoke") current = false;
    if (reason === "abort") controller.abort();
    const text = "a".repeat(500);
    pending.resolve(text);
    await done;
    assert.deepEqual(
      view.list().map((e) => e.text),
      reason === "accept" ? [text] : [],
    );
  }
});

import { workspace } from "@hagent/instructions";
import { cli, session } from "@hagent/interface-cli";
import { serveWeb } from "@hagent/interface-web";

function setup() {
  let models = ["basic", "extra"];
  const ws = workspace({
    catalog: () => ({
      models: [{ id: "chat", name: "Chat" }],
      tools: [],
      extraction: { models, defaultModel: "basic" },
    }),
  });
  const profile = { userId: "u", workspace: ws, authorize: () => true };
  const update = (settings) =>
    ws.edit(
      "u",
      { kind: "defaults", revision: ws.read("u").state.revision, settings },
      [],
    );
  const resolve = (once = {}, temp = false) =>
    ws.resolve("u", { group: null, settings: {} }, once, temp);
  return {
    profile,
    update,
    resolve,
    restrict() {
      models = ["basic"];
    },
  };
}
test("Extraction selection is separate from chat settings and constrained by host policy", () => {
  const { update, resolve, restrict } = setup();
  assert.equal(resolve().extraction, "basic");
  assert.equal(resolve({ extraction: "extra" }).model, "chat");
  assert.throws(() => update({ extraction: "invented" }));
  assert.throws(() => resolve({ extraction: true }));
  update({ extraction: false });
  assert.equal(resolve({ extraction: "extra" }).extraction, false);
  assert.equal(resolve().memory, true);
  update({ extraction: "extra" });
  assert.equal(resolve().extraction, "extra");
  assert.equal(resolve({ memory: false }).extraction, false);
  assert.equal(resolve({}, true).extraction, false);
  restrict();
  assert.equal(resolve().extraction, false);
  assert.throws(() => resolve({ extraction: "extra" }));
});

test("A host can correct an existing item, merge candidates and skip duplicates using its scoped view", async () => {
  const notes = memory({ scope: "work" });
  const original = notes.save("old");
  const { afterReply } = memoryContext(notes, {
    capture: {
      async extract() {
        return ["new", "new", "", "reject", "detail"];
      },
      accept: (text) => text !== "reject",
      commit(candidates) {
        assert.deepEqual(candidates, ["new", "detail"]);
        notes.update(original.id, candidates.join(" / "));
      },
    },
  });
  await afterReply("ok", new AbortController().signal, async () => true);
  assert.deepEqual(
    notes.list().map((e) => [e.id, e.text]),
    [[original.id, "new / detail"]],
  );
});

const terminal = { output() {}, progress() {} };
function synthetic(log) {
  return {
    model: "chat",
    provider: {
      capabilities: { tools: false, streaming: false },
      async generate(r) {
        log.push(r.messages.map((m) => m.text));
        return { text: "answer" };
      },
    },
  };
}
test("CLI requests and sessions share recall and extraction without committing injected text", async (t) => {
  const { profile, update } = setup();
  const log = [],
    seen = [],
    notes = memory({ scope: "personal" });
  notes.save("only for this request");
  const options = {
    profile,
    terminal,
    memory: () =>
      memoryContext(notes, {
        recall: { limit: 1, score: () => 1 },
        capture: {
          async extract(answer, signal, model) {
            seen.push(model);
            return ["A", "A", "B", "  "];
          },
          accept: (text) => !notes.search().some((e) => e.text === text),
        },
      }),
  };
  update({ extraction: "extra" });
  const result = await cli(
    "first",
    { ...synthetic(log), ...options },
    terminal,
  );
  assert.equal(
    result.messages.some((m) => m.text?.includes("only for this request")),
    false,
  );
  assert.deepEqual(
    notes.list().map((e) => e.text),
    ["only for this request", "A", "B"],
  );
  const s = session({ ...options, agent: () => synthetic(log) });
  t.after(() => s.close());
  await s.submit("second");
  update({ memory: false });
  await s.submit("third");
  assert.deepEqual(seen, ["extra", "extra"]);
  assert.match(log[1][0], /only for this request/);
  assert.deepEqual(log[2], ["second", "answer", "third"]);
  update({});
  const side = s.side();
  t.after(() => side.close());
  await side.submit("temporary");
  assert.ok(!JSON.stringify(log.at(-1)).includes("only for this request"));
  assert.equal(seen.length, 2);
});

test("Extraction model changes while selecting discard the whole pending batch", async () => {
  const { profile, update } = setup();
  const notes = memory({ scope: "s" });
  await cli(
    "prompt",
    {
      ...synthetic([]),
      profile,
      memory: () =>
        memoryContext(notes, {
          capture: {
            async extract() {
              update({ extraction: "extra" });
              return ["a", "b"];
            },
            accept: () => true,
          },
        }),
    },
    terminal,
  );
  assert.equal(notes.list().length, 0);
});
test(
  "Web captures after completion, with private recall excluded from the saved conversation",
  { timeout: 5000 },
  async (t) => {
    const log = [],
      notes = memory({ scope: "s" }),
      store = new Map();
    notes.save("private");
    const complete = Promise.withResolvers();
    const host = await serveWeb({
      store,
      agent: () => synthetic(log),
      onError: complete.reject,
      requestMemory: ({ prompt }) =>
        memoryContext(notes, {
          recall: { limit: 1, score: () => 1 },
          capture: {
            async extract(answer) {
              return [prompt, answer];
            },
            accept: () => true,
            commit(items) {
              for (const text of items) notes.save(text);
              complete.resolve();
            },
          },
        }),
    });
    t.after(() => host.close());
    const url = new URL(host.url);
    const response = await fetch(url.origin + "/tasks", {
      method: "POST",
      headers: {
        origin: url.origin,
        authorization: "Bearer " + url.hash.slice(1),
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "hello" }),
    });
    assert.ok(response.ok);
    await complete.promise;
    assert.deepEqual(
      notes.list().map((e) => e.text),
      ["private", "hello", "answer"],
    );
    assert.match(log[0][0], /private/);
    assert.ok(!JSON.stringify([...store.values()]).includes("private"));
  },
);

test("A memory tool cannot run after revocation while the model was responding", async () => {
  const { memoryTools } = await import("@hagent/memory");
  const ws = workspace({
    catalog: () => ({
      models: [{ id: "chat", name: "chat" }],
      tools: ["memory_search"],
    }),
  });
  const calls = [];
  const notes = memory({
    scope: "s",
    allow() {
      calls.push("read");
      return true;
    },
  });
  notes.save("secret");
  calls.length = 0;
  const result = await cli(
    "query",
    {
      profile: { userId: "u", workspace: ws, authorize: () => true },
      model: "chat",
      tools: memoryTools(notes, ["search"]),
      provider: {
        capabilities: { streaming: false, tools: true },
        async generate() {
          ws.edit(
            "u",
            { kind: "defaults", revision: 0, settings: { memory: false } },
            [],
          );
          return {
            text: "",
            calls: [{ id: "c", name: "memory_search", args: { query: "" } }],
          };
        },
      },
    },
    terminal,
  );
  assert.notEqual(result.status, "completed");
  assert.deepEqual(calls, []);
});

test("Recall refreshes on every model request including tool continuations", async () => {
  const { bindMemory } = await import("@hagent/memory");
  const log = [];
  let enabled = true;
  const bound = bindMemory(synthetic(log).provider, {
    open: () => ({ items: ["once"] }),
    settings: () => ({ memory: enabled, extraction: false }),
  });
  const q = {
    messages: [{ role: "user", text: "q" }],
    signal: new AbortController().signal,
  };
  await bound.provider.generate(q);
  enabled = false;
  await bound.provider.generate(q);
  assert.match(log[0][0], /once/);
  assert.deepEqual(log[1], ["q"]);
  assert.equal(q.messages.length, 1);
});
