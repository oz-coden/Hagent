// Single-use stdio entry point. The manager supplies a fresh isolated process.
import variant from "@jitl/quickjs-wasmfile-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from "quickjs-emscripten-core";
import {
  diagnostic,
  encode,
  frames,
  validateRequest,
  workerLimits,
  type Frame,
  type WorkerLimits,
} from "./index.js";

async function evaluate(
  request: Frame,
  limits: WorkerLimits,
  input: AsyncGenerator<Frame>,
) {
  const { code:source, program } = validateRequest(request, limits);
  let code = source;
  if (request.language === "lua") throw Error("Unexpected language");
  if (request.language === "typescript") {
    try {
      const {stripTypeScriptTypes} = await import("node:module");
      code = stripTypeScriptTypes(source,{mode:"strip"});
    } catch (error) {
      return {ok:false,code:"SYNTAX_ERROR",kind: error instanceof Error && "code" in error &&
        error.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" ? "UnsupportedTypeScript" : "SyntaxError"};
    }
  }
  const wasm = await newQuickJSWASMModuleFromVariant(
    variant as unknown as typeof variant.default,
  );
  const runtime = wasm.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(limits.stackBytes);
  let deadline = performance.now() + limits.cpuMs;
  let interrupted = false;
  runtime.setInterruptHandler(() => {
    if (performance.now() >= deadline) interrupted = true;
    return interrupted;
  });
  let stage = "RUNTIME_ERROR";
  const vm = runtime.newContext();
  const logs: string[] = [];
  let size = 2,
    seq = 0,
    failed = false;
  const pending: {
    id: number;
    method: string;
    args: unknown[];
    promise: QuickJSDeferredPromise;
  }[] = [];
  let root: QuickJSHandle | undefined;
  try {
    const log = vm.newFunction("log", (...values) => {
      const line = values
        .map((v) => {
          const x = vm.dump(v);
          return typeof x === "string" ? x : JSON.stringify(x);
        })
        .join(" ");
      size += Buffer.byteLength(JSON.stringify(line)) + (logs.length ? 1 : 0);
      if (size <= limits.logBytes) logs.push(line);
    });
    vm.setProp(vm.global, "log", log);
    log.dispose();
    vm.unwrapResult(
      vm.evalCode("globalThis.console={log:globalThis.log}"),
    ).dispose();
    if (program) {
      const bridge = vm.newFunction("rpc", (name, payload) => {
        try {
          if (++seq > limits.calls) throw Error("Call limit");
          const method = vm.getString(name),
            raw = vm.getString(payload);
          if (Buffer.byteLength(raw) > 24000)
            throw Error("Arguments too large");
          const args = JSON.parse(raw);
          if (!Array.isArray(args)) throw Error("Invalid arguments");
          const promise = vm.newPromise();
          pending.push({ id: seq, method, args, promise });
          return promise.handle.dup();
        } catch {
          failed = true;
          throw Error("Program RPC failed");
        }
      });
      vm.setProp(vm.global, "__rpc", bridge);
      bridge.dispose();
      vm.unwrapResult(
        vm.evalCode(`
       ((rpc,parse,stringify)=>{
         const bind=name=>async (...args)=>parse(await rpc(name,stringify(args)));
         globalThis.actions={call:bind("actions.call")};
         globalThis.state={get:bind("state.get"),set:bind("state.set"),delete:bind("state.delete")};
         globalThis.agent={run:bind("agent.run"),generate:bind("agent.generate")};
         globalThis.notify=bind("notify");
         delete globalThis.__rpc;
       })(__rpc,JSON.parse,JSON.stringify)
     `),
      ).dispose();
    }
    root = vm.unwrapResult(
      vm.evalCode(
        program ? "(async()=>{\n" + code + "\n})()" : code,
        "guest.js",
      ),
    );
    function result(handle: QuickJSHandle) {
      stage = "SERIALIZATION_ERROR";
      const value = vm.dump(handle) ?? null;
      const raw = JSON.stringify(value);
      if (raw === undefined || Buffer.byteLength(raw) > limits.outputBytes)
        return { ok: false, code: "OUTPUT_LIMIT" };
      stage = "RUNTIME_ERROR";
      return program
        ? { type: "result", ok: true, value, logs }
        : {
            ok: true,
            result: typeof value === "string" ? value : raw,
            stdout: logs,
          };
    }
    if (!program) {
      if (size > limits.logBytes) return { ok: false, code: "OUTPUT_LIMIT" };
      const reply = result(root);
      return interrupted ? { ok: false, code: "TIMEOUT" } : reply;
    }
    while (true) {
      const jobs = runtime.executePendingJobs();
      if (jobs.error) {
        jobs.error.dispose();
        throw Error("Job failed");
      }
      if (failed || performance.now() >= deadline) throw Error("Worker limit");
      const state = vm.getPromiseState(root);
      if (state.type === "rejected") {
        state.error.dispose();
        throw Error("Program failed");
      }
      if (state.type === "fulfilled") {
        try {
          if (pending.length) throw Error("Unfinished call");
          return result(state.value);
        } finally {
          state.value.dispose();
        }
      }
      const next = pending[0];
      if (!next) throw Error("Program stalled");
      process.stdout.write(
        encode(
          { type: "call", id: next.id, method: next.method, args: next.args },
          limits.frameBytes,
        ),
      );
      const start = performance.now();
      const reply = await input.next();
      deadline += performance.now() - start;
      if (
        reply.done ||
        reply.value.id !== next.id ||
        reply.value.ok !== true ||
        !("value" in reply.value)
      )
        throw Error("Missing reply");
      const data = vm.newString(JSON.stringify(reply.value.value));
      try {
        next.promise.resolve(data);
      } finally {
        data.dispose();
      }
      pending.shift();
      next.promise.dispose();
    }
  } catch (error) {
    // Never send guest exception strings, stacks or host paths over the wire.
    if (program) throw error;
    if (interrupted) return { ok: false, code: "TIMEOUT" };
    if (stage === "RUNTIME_ERROR" && error instanceof Error) {
      const location = typeof error.stack === "string" && /guest\.js:(\d+)(?::(\d+))?/.exec(error.stack);
      const kind = error.name === "TypeError" && error.message === "cannot convert bigint to number"
        ? "BigIntMix" : error.name;
      return diagnostic({ok:false, code:error.name === "SyntaxError" ? "SYNTAX_ERROR" : stage,
        kind, ...(location && {line:Number(location[1]),column:Number(location[2])})})!;
    }
    return { ok: false, code: stage };
  } finally {
    for (const p of pending) p.promise.dispose();
    root?.dispose();
    vm.dispose();
    runtime.dispose();
  }
}
async function main() {
  const limits = workerLimits(JSON.parse(process.argv[2] ?? "{}"));
  const input = frames(process.stdin, limits.frameBytes);
  try {
    const first = await input.next();
    if (first.done) throw Error("No input");
    process.stdout.write(
      encode(await evaluate(first.value, limits, input), limits.frameBytes),
    );
  } catch {
    process.stdout.write('{"ok":false}\n');
  } finally {
    process.stdin.destroy();
  }
}
if (import.meta.main) await main();
