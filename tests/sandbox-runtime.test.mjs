import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, rmSync, cpSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {runtimeFiles} from "../packages/sandbox-manager/dist/runtimes.js";
import { sandboxClient, quickJS, execute, programs, programDelivery } from "@hagent/sandbox";
import { delivery } from "@hagent/delivery";
import { limits } from "@hagent/limits";
import { manager, linuxCommand, serveSandbox } from "@hagent/sandbox-manager";
import {
  workerPath,
  workerModules,
  defaults,
  workerLimits,
  encode,
  validateRequest,
  frames,
} from "@hagent/sandbox-quickjs";
import { serviceDefinition } from "../packages/sandbox-manager/dist/cli.js";

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), "hagent-isolation-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
// Only synthetic inputs in this test fixture. The production launcher always requires Linux isolation.
function fixture(t) {
  const root = temp(t);
  for (const language of ["javascript","lua"]) {
    const {worker,modules,index}=runtimeFiles(language);
    for(const m of modules) cpSync(m.root,join(root,"node_modules",m.name),{recursive:true});
    copyFileSync(worker,join(root,language+".mjs"));
    if(index)copyFileSync(join(dirname(worker),"index.js"),join(root,"index.js"));
  }
  copyFileSync(join(dirname(workerPath()),"../package.json"),join(root,"package.json"));
  const children = new Set();
  const statuses = [];
  function launch({ limits, language }) {
    const node = [
      process.execPath,
      "--permission",
      "--conditions=hagent-worker",
      "--allow-fs-read=" + root,
      join(root, language==="lua"?"lua.mjs":"javascript.mjs"),
      JSON.stringify(limits),
    ];
    const args =
      process.platform === "linux" && existsSync("/usr/bin/prlimit")
        ? ["/usr/bin/prlimit", "--core=0:0", "--cpu=6:7", "--", ...node]
        : node;
    const child = spawn(args[0], args.slice(1), {
      cwd: root,
      env: {},
      stdio: ["pipe", "pipe", "inherit"],
      timeout: 12000,
      killSignal: "SIGKILL",
    });
    children.add(child);
    const closed = once(child, "close").then(([code, signal]) => {
      children.delete(child);
      statuses.push({ code, signal });
      return code === 0;
    });
    return {
      input: child.stdin,
      output: child.stdout,
      closed,
      async terminate() {
        child.kill("SIGKILL");
        await closed;
      },
    };
  }
  t.after(() => {
    for (const p of children) p.kill("SIGKILL");
  });
  return { launch, children, statuses };
}
async function connect(t, options = {}) {
  const path = join(temp(t), "worker.sock");
  const workers = fixture(t);
  const settings = { launch: workers.launch, ...options };
  let service;
  try {
    service = await serveSandbox(path, settings);
    t.after(() => service.close());
  } catch (e) {
    if (!["EPERM", "EACCES"].includes(e.code)) throw e;
    t.diagnostic("Test-only loopback, Unix bind unavailable");
    const original = net.createConnection;
    service = manager(settings);
    const server = net.createServer(service.accept);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    net.createConnection = (options) => {
      assert.equal(options.path, path);
      return original({ host: "127.0.0.1", port: server.address().port });
    };
    syncBuiltinESMExports();
    t.after(async () => {
      net.createConnection = original;
      syncBuiltinESMExports();
      await service.close();
      await new Promise((resolve) => server.close(resolve));
    });
  }
  return { ...workers, path, runtime: quickJS(path) };
}
const failure = (e) => e.failure?.code === "EXECUTION_FAILED";
test("wire limits count UTF-16 units, UTF-8 bytes and newline equally for both modes", async (t) => {
  const { runtime, path } = await connect(t);
  assert.equal(
    (await execute(runtime, "42//" + "あ".repeat(9996))).value,
    "42",
  );
  assert.equal(
    (await programs(runtime).run({ code: "return 42;//" + "あ".repeat(6000) }))
      .value,
    42,
  );
  const code = "42//あ" + "a".repeat(80);
  const frame = { code };
  const bytes = Buffer.byteLength(encode(frame, 65536));
  const opts = { sourceBytes: 87, frameBytes: bytes };
  assert.doesNotThrow(() => validateRequest(frame, workerLimits(opts)));
  assert.throws(() =>
    validateRequest(frame, workerLimits({ ...opts, sourceBytes: 86 })),
  );
  assert.throws(() =>
    validateRequest(frame, workerLimits({ ...opts, frameBytes: bytes - 1 })),
  );
  assert.equal((await execute(quickJS(path, opts), code)).value, "42");
  await assert.rejects(
    execute(quickJS(path, { sourceBytes: 86 }), code),
    (e) => e.failure.code === "INVALID_SOURCE",
  );
  await assert.rejects(
    execute(quickJS(path, { frameBytes: bytes - 1 }), code),
    (e) => e.failure.code === "FRAME_LIMIT",
  );
  await assert.rejects(
    programs(runtime).run({ code: "a".repeat(10000) }),
    (e) => e.failure.code === "INVALID_SOURCE",
  );
  await assert.rejects(
    frames([Buffer.from([123, 34, 255, 34, 58, 49, 125, 10])], 100).next(),
  );
});
test("QuickJS interrupts a non-terminating program with a short evaluation budget", async (t) => {
  const { runtime } = await connect(t, { limits: { cpuMs: 100 } });
  await assert.rejects(execute(runtime, "while(true){}"), e => e.failure?.code === "TIMEOUT");
});
test("one-shot QuickJS, WASM limits, fresh globals and no host bindings", async (t) => {
  // Context initialization can consume a short wall-clock budget on a busy host.
  const { runtime } = await connect(t, { limits: { cpuMs: 1000 } });
  assert.deepEqual(
    await execute(runtime, 'console.log("日本語");globalThis.x=1;6*7'),
    { value: "42", logs: ["日本語"] },
  );
  assert.equal(
    (
      await execute(
        runtime,
        '[typeof x,typeof process,typeof require,typeof fetch,typeof actions].join(",")',
      )
    ).value,
    Array(5).fill("undefined").join(","),
  );
  for (const [code, reason] of [
    ["while(true){}", "TIMEOUT"],
    ["new ArrayBuffer(40*1024*1024);42", "RUNTIME_ERROR"],
    ['"x".repeat(5000)', "OUTPUT_LIMIT"],
    ["const = 1", "SYNTAX_ERROR"],
    ["123n", "SERIALIZATION_ERROR"],
  ])
    await assert.rejects(execute(runtime, code), e => e.failure?.code === reason);
  assert.equal((await execute(runtime, "42")).value, "42");
});
test("real Program RPC, rollback, revocation and delivery replay protection", async (t) => {
  const { runtime } = await connect(t);
  let sends = 0,
    allow = false,
    fail = true;
  const content = new Map(),
    state = new Map();
  const host = programs(runtime, {
    state: {
      get: (k) => state.get(k),
      set(k, v) {
        if (fail) throw Error("disk");
        state.set(k, v);
      },
    },
  });
  const q = delivery({
    authorize: () => true,
    adapters: {
      out: {
        send: () => {
          sends++;
          return { status: "accepted" };
        },
      },
    },
  });
  const opts = {
    stateKey: "task",
    input: { value: 21 },
    authorize: ({ method }) => method !== "state.commit" || allow,
    tools: [
      {
        name: "double",
        description: "twice",
        parameters: { type: "object" },
        execute: (x) => x.n * 2,
      },
    ],
    agent: { generate: () => "answer" },
    delivery: programDelivery(
      q,
      {
        id: "occurrence",
        contentId: "ref",
        owner: "user",
        at: 0,
        destinations: [{ target: "room", adapter: "out" }],
      },
      (key, text) => {
        if (content.has(key)) assert.equal(content.get(key), text);
        content.set(key, text);
      },
    ),
  };
  const source = {
    code: 'const x=await tools.call("double",{n:input.value});await state.set("x",x);await notify(await agent.generate({prompt:"test"}));log("ok");return x',
  };
  await assert.rejects(
    host.run(source, opts),
    (e) => e.failure.code === "DENIED",
  );
  assert.equal(q.list().length, 0);
  allow = true;
  await assert.rejects(host.run(source, opts), /disk/);
  await q.dispatch();
  assert.equal(sends, 1);
  fail = false;
  assert.deepEqual(await host.run(source, opts), { value: 42, logs: ["ok"] });
  await q.dispatch();
  assert.equal(sends, 1);
  assert.equal(content.get("ref"), "answer");
  assert.equal(
    (await host.run({ code: 'return await state.get("x")' }, opts)).value,
    42,
  );
  await assert.rejects(
    host.run({ code: 'state.set("x",1);return 2' }, opts),
    failure,
  );
  await assert.rejects(
    host.run({ code: 'await state.set("x",1);throw Error("failed")' }, opts),
    failure,
  );
  assert.equal(state.get("task").x, 42);
});
test("queue admission, RPC disconnect, abnormal exit and worker cleanup", async (t) => {
  const gate = limits({ rules: { sandbox: { concurrent: 1 } }, maxQueue: 1 });
  const { runtime, children, statuses } = await connect(t, {
    admission: gate,
    waitMs: 3000,
  });
  const host = programs(runtime);
  const entered = Promise.withResolvers();
  const abort = new AbortController();
  const task = host.run(
    { code: 'return await agent.generate({prompt:"pause"})' },
    {
      signal: abort.signal,
      agent: {
        generate: (_, signal) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason));
            entered.resolve();
          }),
      },
    },
  );
  await Promise.race([entered.promise, task]);
  const second = execute(runtime, "42");
  for (let i = 0; i < 100 && !(await gate.inspect()).waiting.length; i++)
    await sleep(10);
  await assert.rejects(execute(runtime, "0"), failure);
  abort.abort();
  await assert.rejects(task, { name: "AbortError" });
  assert.equal((await second).value, "42");
  assert.equal(children.size, 0);
  assert.ok(statuses.some((s) => s.signal === "SIGKILL" || s.code !== 0));
  const crashing = execute(runtime, "while(true){}");
  for (let i = 0; i < 100 && !children.size; i++) await sleep(5);
  for (const p of children) p.kill("SIGKILL");
  await assert.rejects(crashing);
  assert.equal((await execute(runtime, "43")).value, "43");
  assert.equal((await gate.inspect()).running.length, 0);
});
test("launcher policy, setup escaping and unavailable service fail closed", async (t) => {
  const args = linuxCommand("hagent-worker-abc.service", defaults, 5000);
  for (const flag of [
    "--unshare-user",
    "--disable-userns",
    "--unshare-all",
    "--clearenv",
    "--die-with-parent",
    "MemorySwapMax=0",
    "KillMode=control-group",
    "--permission",
  ])
    assert.ok(args.includes(flag));
  assert.throws(() => linuxCommand("other", defaults, 100));
  assert.match(serviceDefinition("/usr/bin/node", "/a %b/cli.js"), /%%b/);
  assert.throws(() => serviceDefinition("/usr/bin/node", "/x\nBad=1"));
  await assert.rejects(
    execute(quickJS(join(temp(t), "missing.sock")), "42"),
    (e) => e.failure.code === "SANDBOX_UNAVAILABLE",
  );
});

test(
  "Linux CPU hard limit kills an over-budget child independently of the VM timer",
  { skip: process.platform !== "linux" || !existsSync("/usr/bin/prlimit") },
  () => {
    const p = spawnSync(
      "/usr/bin/prlimit",
      [
        "--core=0:0",
        "--cpu=1:1",
        "--",
        process.execPath,
        workerPath(),
        JSON.stringify({ cpuMs: 5000 }),
      ],
      { input: '{"code":"while(true){}"}\n', timeout: 9000, env: {} },
    );
    assert.ifError(p.error);
    assert.equal(p.signal, "SIGKILL");
  },
);

test("a deadline terminates a running worker before the next request", async (t) => {
  const { runtime, children } = await connect(t);
  const request = execute(runtime, "while(true){}", { timeoutMs: 300 });
  await assert.rejects(request, (e) => e.failure.code === "TIMEOUT");
  for (let i = 0; i < 100 && children.size; i++) await sleep(10);
  assert.equal(children.size, 0);
  assert.equal((await execute(runtime, "42")).value, "42");
});
test("policy changes during notification storage prevent enqueue and state commit", async () => {
  const state = new Map();
  let allowed = true;
  const runtime = {
    async execute({ program }) {
      await program.call("state.set", ["n", 1]);
      await program.call("notify", ["hi"]);
      return { value: null, logs: [] };
    },
  };
  const host = programs(runtime, { state });
  const queue = delivery({
    authorize: () => true,
    adapters: { out: { send: () => ({ status: "accepted" }) } },
  });
  await assert.rejects(
    host.run(
      { code: "test" },
      {
        stateKey: "job",
        authorize: () => allowed,
        delivery: programDelivery(
          queue,
          {
            id: "run",
            owner: "user",
            contentId: "content",
            at: 0,
            destinations: [{ adapter: "out", target: "chat" }],
          },
          () => {
            allowed = false;
          },
        ),
      },
    ),
    (e) => e.failure.code === "DENIED",
  );
  assert.deepEqual(queue.list(), []);
  assert.equal(state.size, 0);
});

test("extra languages require opt-in and never extend Program",async t=>{
  const {path}=await connect(t);
  for(const lang of ["typescript","lua"])
    await assert.rejects(execute(sandboxClient(path,lang),"42"),e=>e.failure.code==="LANGUAGE_DISABLED");
  assert.throws(()=>validateRequest({program:true,language:"lua",code:"return 1"},defaults));
  assert.throws(()=>sandboxClient(path,"unknown"));
});
test("isolated runtime selection, typed JS and restricted Lua",async t=>{
  const {path,runtime}=await connect(t,{extraLanguages:["typescript","lua"],limits:{cpuMs:300}});
  const ts=sandboxClient(path,"typescript"),lua=sandboxClient(path,"lua");
  assert.equal((await execute(ts,"const sq=(x:number):number=>x*x; sq(6)")).value,"36");
  await assert.rejects(execute(runtime,"const m=36;\nm & 1n"),e=>
    e.failure.code==="RUNTIME_ERROR" && /TypeError.*bigint.*line 2/.test(e.failure.message));
  assert.deepEqual(await execute(lua,"print(6*7); return 7"),{value:"7",logs:["42"]});
  assert.equal((await execute(lua,"return os==nil and io==nil and load==nil and dofile==nil and loadfile==nil and debug==nil and package==nil and require==nil")).value,"true");
  for(const [src,code] of [["while true do end","TIMEOUT"],["return )","SYNTAX_ERROR"],["os.execute()","RUNTIME_ERROR"]])
    await assert.rejects(execute(lua,src),e=>e.failure.code===code);
  const args=linuxCommand("hagent-worker-abc.service",defaults,5000,{},"lua");
  assert.ok(args.includes("--permission") && args.includes("--unshare-all"));
  assert.ok(!args.some(x=>x.includes("quickjs-emscripten")));
});
