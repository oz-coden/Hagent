import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { sqlite } from "@hagent/storage-sqlite";
import { invokeTool } from "@hagent/core";
import { scheduler } from "@hagent/scheduler";
import { registerForecast } from "../examples/scheduled-program.mjs";
import {
  programs,
  quickJS,
  execute,
  programTool,
  programManagementTools,
  sandboxTool,
} from "@hagent/sandbox";
const runtime = (fn) => ({
  async execute({ program, code, signal }) {
    return { value: await fn(program, code, signal), logs: [] };
  },
});
const tool = {
  name: "read",
  description: "read",
  parameters: { type: "object", required: ["id"] },
  execute: ({ id }) => ({ id }),
};

test("programs use scoped JSON and approved tools, ordinary execution has no RPC", async () => {
  const rt = runtime(async (p, code) =>
    p ? await p.call("actions.call", ["read", p.input]) : code,
  );
  assert.deepEqual(await invokeTool(sandboxTool(rt), { code: "ok" }), {
    value: "ok",
    logs: [],
  });
  const host = programs(rt);
  host.register("demo", "body");
  const wrapper = programTool(host, (id) =>
    id === "demo" ? { tools: [tool] } : false,
  );
  assert.deepEqual(
    await invokeTool(wrapper, { id: "demo", input: { id: 1 } }),
    { id: 1 },
  );
  await assert.rejects(invokeTool(wrapper, { id: "other" }), /unavailable/);
  await assert.rejects(
    host.run({ id: "demo" }, { input: { id: 1 } }),
    /Tool unavailable/,
  );
  await assert.rejects(
    host.run({ id: "demo" }, { input: {}, tools: [tool] }),
    /Invalid arguments/,
  );
  await assert.rejects(
    host.run(
      { id: "demo" },
      { input: { id: 1 }, tools: [tool], authorize: () => false },
    ),
    /denied/,
  );
});
test("separate catalog permissions, conflict checks and no implicit execution", async () => {
  const host = programs(runtime(assert.fail));
  const [create, update, remove] = programManagementTools(
    host,
    ["create", "update", "delete"],
    (c) => c.id === "a",
  );
  await assert.rejects(invokeTool(create, { id: "b", code: "1" }), /denied/);
  await invokeTool(create, { id: "a", code: "1" });
  await assert.rejects(invokeTool(create, { id: "a", code: "2" }), /cannot/);
  await invokeTool(update, { id: "a", code: "2" });
  assert.equal(host.get("a"), "2");
  const [race] = programManagementTools(host, ["update"], () => {
    host.register("a", "3");
    return true;
  });
  await assert.rejects(invokeTool(race, { id: "a", code: "4" }), /changed/);
  await invokeTool(remove, { id: "a" });
  assert.equal(host.get("a"), undefined);
});
test("transactional state and notification staging survive SQLite reopen", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "state-")),
    path = join(dir, "db");
  let db = sqlite(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const messages = [];
  const options = { stateKey: "task", notify: (text) => messages.push(text) };
  const open = () =>
    programs(
      runtime(async (p, code) => {
        const value = await p.call("state.get", ["x"]);
        await p.call("state.set", ["x", (value ?? 0) + 1]);
        await p.call("notify", ["ok"]);
        if (code === "fail") throw Error("failure");
        return value;
      }),
      { catalog: db.table("catalog"), state: db.table("state") },
    );
  let host = open();
  host.register("ok", "body");
  assert.equal((await host.run({ id: "ok" }, options)).value, null);
  await assert.rejects(host.run({ code: "fail" }, options));
  await assert.rejects(
    host.run(
      { id: "ok" },
      {
        ...options,
        notify: () => {
          throw Error("unknown");
        },
      },
    ),
  );
  assert.deepEqual(messages, ["ok"]);
  db.close();
  db = sqlite(path);
  host = open();
  assert.equal((await host.run({ id: "ok" }, options)).value, 1);
  assert.equal(
    (await host.run({ id: "ok" }, { ...options, stateKey: "other" })).value,
    null,
  );
});
test("late revocation, call limits and untrusted keys never commit state", async () => {
  for (const [method, args] of [
    ["state.set", ["__proto__", 1]],
    ["state.set", ["a", "x".repeat(16400)]],
    ["agent.run", [{ prompt: "hi" }]],
    ["notify", [""]],
    ["shell", []],
  ]) {
    const host = programs(runtime((p) => p.call(method, args)));
    await assert.rejects(host.run({ code: "x" }, { stateKey: "key" }));
  }
  const state = new Map();
  const host = programs(
    runtime(async (p) => {
      await p.call("state.set", ["x", 1]);
      return p.call("notify", ["hello"]);
    }),
    { state },
  );
  let checks = 0;
  await assert.rejects(
    host.run(
      { code: "x" },
      {
        stateKey: "key",
        notify: assert.fail,
        authorize: ({ method }) => method !== "notify" || ++checks === 1,
      },
    ),
    /denied/,
  );
  await assert.rejects(
    host.run(
      { code: "x" },
      { stateKey: "key", notify: assert.fail, maxCalls: 1 },
    ),
    /limit/,
  );
  assert.equal(state.size, 0);
});
test("agent calls share one allowance and cannot override host options", async () => {
  const host = programs(
    runtime(async ({ call }) => {
      await call("agent.generate", [{ prompt: "one" }]);
      return call("agent.run", [{ prompt: "two" }]);
    }),
  );
  let n = 0;
  await assert.rejects(
    host.run(
      { code: "x" },
      { agent: { generate: () => String(++n), run: () => String(++n) } },
    ),
    /unavailable/,
  );
  assert.equal(n, 1);
});
test("cancellation, timeout and overlapping state holders", async () => {
  const gate = Promise.withResolvers();
  const ac = new AbortController();
  const rt = runtime(async (p) => {
    await gate.promise;
    return p.call("notify", ["late"]);
  });
  const host = programs(rt);
  const options = { signal: ac.signal, stateKey: "a", notify: assert.fail };
  const first = host.run({ code: "body" }, options);
  await assert.rejects(host.run({ code: "body" }, options), /in use/);
  ac.abort();
  await assert.rejects(first, { name: "AbortError" });
  await assert.rejects(
    host.run(
      { code: "x" },
      { timeoutMs: 10, stateKey: "a", notify: assert.fail },
    ),
    /deadline/,
  );
  gate.resolve();
});

// Prefer real Unix sockets. Some CI containers only allow loopback listeners.
async function fixture(t, reply) {
  const dir = mkdtempSync(join(tmpdir(), "hagent-")),
    path = join(dir, "worker.sock");
  const errors = [];
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    const frames = createInterface({ input: socket })[Symbol.asyncIterator]();
    const read = async () => JSON.parse((await frames.next()).value);
    const send = (frame) => socket.write(JSON.stringify(frame) + "\n");
    void reply(read, send, socket)
      .catch((error) => errors.push(error))
      .finally(() => socket.end());
  });
  const original = net.createConnection;
  t.after(async () => {
    net.createConnection = original;
    syncBuiltinESMExports();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  try {
    server.listen(path);
    await once(server, "listening");
  } catch (error) {
    if (!["EPERM", "EACCES"].includes(error.code)) throw error;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.diagnostic("Unix bind unavailable, test only: loopback transport");
    net.createConnection = (options) => {
      assert.equal(options.path, path);
      return original({ host: "127.0.0.1", port: server.address().port });
    };
    syncBuiltinESMExports();
  }
  return path;
}
test("QuickJS framing: fresh connections, raw code, bad IDs and invalid frames", async (t) => {
  const path = await fixture(t, async (read, send, socket) => {
    const request = await read();
    if (!request.program) {
      assert.deepEqual(request, { code: "1+1" });
      socket.write('{"ok":true,');
      socket.write('"result":"2","stdout":[]}\n');
    } else if (request.code.endsWith("bad"))
      send({ type: "call", id: 2, method: "notify", args: ["hi"] });
    else socket.write("a".repeat(65536));
  });
  const rt = quickJS(path);
  assert.equal((await execute(rt, "1+1")).value, "2");
  await assert.rejects(
    programs(rt).run({ code: "bad" }, { notify: assert.fail }),
    /Invalid Program request/,
  );
  await assert.rejects(programs(rt).run({ code: "large" }), /too large/);
});
test("scheduled forecast: model and delivery run only for the first rainy forecast", async (t) => {
  const path = await fixture(t, async (read, send) => {
    const request = await read();
    assert.equal(request.program, true);
    assert.match(request.code, /Yokohama/);
    let id = 0;
    async function rpc(method, ...args) {
      send({ type: "call", id: ++id, method, args });
      const reply = await read();
      assert.equal(reply.id, id);
      assert.equal(reply.ok, true);
      return reply.value;
    }
    const { rain } = await rpc("actions.call", "get_weather", {
      location: "Yokohama",
    });
    const done = await rpc("state.get", "date");
    if (rain && !done) {
      const msg = await rpc("agent.generate", { prompt: "forecast" });
      await rpc("notify", msg);
      await rpc("state.set", "date", "today");
    }
    send({ type: "result", ok: true, value: rain && !done, logs: [] });
  });
  let now = 0,
    calls = 0,
    models = 0;
  const notifications = [];
  const clock = scheduler({ now: () => now, saveOutput: true });
  t.after(() => clock.stop());
  let controlled = 0;
  registerForecast({
    clock,
    control: (request) => {
      controlled++;
      return request.execute();
    },
    socketPath: path,
    weather: {
      ...tool,
      name: "get_weather",
      parameters: { type: "object" },
      execute() {
        return { rain: ++calls > 1 };
      },
    },
    generate: () => {
      models++;
      return "Rain";
    },
    notify: (text) => notifications.push(text),
    authorize: () => true,
  });
  const id = clock.schedule({
    type: "forecast",
    data: { city: "Yokohama" },
    every: 100,
    count: 3,
  });
  for (now = 100; now <= 300; now += 100) {
    clock.tick();
    await clock.idle();
  }
  assert.deepEqual(
    clock.history(id).map((e) => e.output),
    [false, true, false],
  );
  assert.equal(controlled, 3);
  assert.deepEqual([calls, models, notifications], [3, 1, ["Rain"]]);
});
