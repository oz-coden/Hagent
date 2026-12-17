import { test } from "node:test";
import assert from "node:assert/strict";
import { scheduler } from "@hagent/scheduler";
import { createCache } from "@hagent/cache";
import { bindMemory } from "@hagent/memory";
import { conversationTools } from "@hagent/turns";
import { invokeTool } from "@hagent/core";

test("resuming after the final due job finished while paused leaves no phantom active task", async () => {
  const store = new Map();
  const clock = scheduler({ now: () => 10, store });
  let calls = 0;
  clock.register("job", () => ++calls);
  const id = clock.schedule({ type: "job", at: 10 });
  clock.tick();
  clock.pause(id);
  await clock.idle();
  assert.equal(clock.get(id).state, "paused");
  assert.ok(clock.resume(id));
  assert.equal(clock.get(id).state, "done");
  assert.equal(store.get(id).state, "done");
  assert.equal(calls, 1);
});

test("revocation while a shared cache read is pending applies to each reader", async () => {
  const cache = createCache({ ttlMs: 1000 });
  const request = { key: "key", scope: "scope" };
  const gate = Promise.withResolvers();
  let allowed = true;
  const first = cache.load(request, () => gate.promise);
  const second = cache.load(
    { ...request, authorize: () => allowed },
    assert.fail,
  );
  await Promise.resolve();
  allowed = false;
  gate.resolve("result");
  assert.equal(await first, "result");
  await assert.rejects(second, /denied/);
});

test("revocation before a fresh lookup completes prevents caching that result", async () => {
  const cache = createCache({ ttlMs: 1000 });
  const request = { key: "key", scope: "scope" };
  let allowed = true;
  await assert.rejects(
    cache.load({ ...request, authorize: () => allowed }, () => {
      allowed = false;
      return "old";
    }),
    /denied/,
  );
  assert.equal(await cache.load(request, () => "new"), "new");
});

test("a binding without a recall hook still honors current access for requests and ordinary tools", async () => {
  const signal = new AbortController().signal;
  let access = true,
    tools = ["send"];
  const bound = bindMemory(
    {
      capabilities: { streaming: false, tools: true },
      generate: async () => ({ text: "ok" }),
    },
    {
      settings: () => ({ memory: false, extraction: false, tools }),
      authorize: () => access,
    },
  );
  const guard = bound.guard(undefined);
  const call = { id: "call", name: "send", args: {} };
  assert.ok(await guard(call, signal));
  tools = [];
  assert.equal(await guard(call, signal), false);
  tools = ["send"];
  access = false;
  assert.equal(await guard(call, signal), false);
  await assert.rejects(
    bound.provider.generate({ signal, messages: [] }),
    /revoked/,
  );
});

test("history search preserves original offsets after case mapping and returns complete Unicode", async () => {
  const [search, get] = conversationTools(
    () => [{ role: "user", text: "İ🍵ab" }],
    { limit: 1, characters: 1 },
  );
  const [hit] = JSON.parse(await invokeTool(search, { query: "🍵" }));
  assert.equal(hit.start, 1);
  assert.equal(hit.text, "🍵");
  assert.equal(
    JSON.parse(
      await invokeTool(get, { id: 0, offset: hit.start + hit.text.length }),
    ).text,
    "a",
  );
});

test("diagnostic failures cannot affect model answers or admission", async () => {
  const { limits } = await import("@hagent/limits");
  const { createMetrics } = await import("@hagent/metrics");
  const fail = () => {
    throw Error("diagnostic offline");
  };
  const rejected = async () => fail();
  const queue = limits({ rules: { a: { concurrent: 1 } } });
  queue.subscribe(rejected);
  assert.equal(await queue.run({ keys: ["a"] }, () => 42), 42);
  const metrics = createMetrics({ store: { get: fail }, onError: fail });
  metrics.observe()({ kind: "tool", name: "read", status: "completed" });
  const bound = bindMemory(
    {
      capabilities: { streaming: false, tools: false },
      generate: async () => ({ text: "ok" }),
    },
    {
      settings: () => undefined,
      open: fail,
      onError: fail,
    },
  );
  assert.equal(
    (
      await bound.provider.generate({
        messages: [],
        signal: new AbortController().signal,
      })
    ).text,
    "ok",
  );
  const clock = scheduler({ now: () => 0, onEvent: fail, onError: rejected });
  clock.register("test", () => true);
  const id = clock.schedule({ type: "test", at: 0 });
  clock.tick();
  await clock.stop();
  assert.equal(clock.get(id).state, "done");
});
