import { createServer, type Socket } from "node:net";
import { chmodSync, lstatSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { Writable, Readable } from "node:stream";
import { once } from "node:events";
import { limits as admission, type Request as Admission } from "@hagent/limits";
import {
  diagnostic, languageOf, type Language,
  workerLimits,
  encode,
  frames,
  validateRequest,
  type WorkerLimits,
  type Frame,
} from "@hagent/sandbox/protocol";
import { linuxLauncher, type LinuxOptions } from "./linux.js";
export { linuxLauncher, linuxCommand, type LinuxOptions } from "./linux.js";
export interface Worker {
  input: Writable;
  output: Readable;
  closed: Promise<boolean>;
  terminate(): Promise<void>;
  unit?: string;
}
export type Launcher = (options: {
  limits: WorkerLimits;
  timeoutMs: number;
  program: boolean;
  language?: Language;
}) => Worker;
export interface ManagerOptions {
  launch?: Launcher;
  extraLanguages?: readonly ("typescript"|"lua")[];
  linux?: LinuxOptions;
  limits?: Partial<WorkerLimits>;
  timeoutMs?: number;
  programTimeoutMs?: number;
  readTimeoutMs?: number;
  concurrent?: number;
  maxQueue?: number;
  waitMs?: number;
  maxConnections?: number;
  admission?: {
    run<T>(
      request: Admission,
      work: (signal: AbortSignal) => Promise<T>,
    ): Promise<T>;
  };
  request?: (program: boolean) => Omit<Admission, "signal">;
}
function duration(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647)
    throw RangeError("Invalid manager limit");
  return value;
}
async function next(iterator: AsyncGenerator<Frame>) {
  const frame = await iterator.next();
  if (frame.done) throw Error("Incomplete exchange");
  return frame.value;
}
export function manager(options: ManagerOptions = {}) {
  const config = workerLimits(options.limits);
  const launch = options.launch ?? linuxLauncher(options.linux);
  const regular = duration(options.timeoutMs ?? 10000),
    program = duration(options.programTimeoutMs ?? 170000);
  const readMs = duration(options.readTimeoutMs ?? 5000);
  const gate =
    options.admission ??
    admission({
      rules: { sandbox: { concurrent: duration(options.concurrent ?? 1) } },
      maxQueue: options.maxQueue ?? 0,
    });
  const max = duration(options.maxConnections ?? 64);
  const sessions = new Map<Socket, Promise<void>>();
  async function handle(socket: Socket) {
    const stop = new AbortController();
    const abort = () => stop.abort();
    socket.on("error", abort);
    socket.once("close", abort);
    socket.once("end", abort);
    const reader = frames(socket, config.frameBytes);
    const timeout = setTimeout(() => socket.destroy(), readMs);
    try {
      const first = await next(reader);
      clearTimeout(timeout);
      const request = validateRequest(first, config);
      const language = languageOf(first);
      if (language !== "javascript" && !options.extraLanguages?.includes(language)) {
        socket.end(encode({ok:false,code:"LANGUAGE_DISABLED"},config.frameBytes),()=>socket.destroy());
        return;
      }
      const timeoutMs = request.program ? program : regular;
      const policy = options.request?.(request.program) ?? {
        keys: ["sandbox"],
        wait: options.waitMs ?? "reject",
      };
      const result = await gate.run(
        { ...policy, signal: stop.signal },
        async (signal) => {
          signal.throwIfAborted();
          const child = launch({
            limits: { ...config },
            timeoutMs,
            program: request.program,language,
          });
          const output = frames(child.output, config.frameBytes);
          let stopping: Promise<void> | undefined;
          const kill = () => {
            child.input.destroy();
            child.output.destroy();
            stopping ??= child.terminate().catch(() => {});
          };
          const cancel = () => {
            socket.destroy();
            kill();
          };
          const timer = setTimeout(cancel, timeoutMs);
          signal.addEventListener("abort", cancel, { once: true });
          child.input.on("error", cancel);
          let success = false;
          try {
            child.input.write(encode(first, config.frameBytes));
            let calls = 0;
            for (;;) {
              const f = await next(output);
              signal.throwIfAborted();
              if (request.program && f.type === "call") {
                if (
                  f.id !== ++calls ||
                  calls > config.calls ||
                  typeof f.method !== "string" ||
                  !Array.isArray(f.args)
                )
                  throw Error("Invalid RPC request");
                socket.write(encode(f, config.frameBytes));
                const reply = await next(reader);
                if (
                  reply.id !== calls ||
                  reply.ok !== true ||
                  !("value" in reply)
                )
                  throw Error("Invalid RPC response");
                child.input.write(encode(reply, config.frameBytes));
                continue;
              }
              const failure = !request.program && diagnostic(f);
              if (failure) {
                child.input.end();
                if (!(await output.next()).done || !(await child.closed))
                  throw Error("Worker did not exit cleanly");
                success = true;
                return failure;
              }
              if (
                f.ok !== true ||
                (request.program ? f.type !== "result" : f.type !== undefined)
              )
                throw Error("Worker failed");
              child.input.end();
              if (!(await output.next()).done || !(await child.closed))
                throw Error("Worker did not exit cleanly");
              success = true;
              return f;
            }
          } finally {
            clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            if (!success) kill();
            await stopping;
            await child.closed;
          }
        },
      );
      if (!socket.destroyed)
        socket.end(encode(result, config.frameBytes), () => socket.destroy());
    } catch {
      if (!socket.destroyed)
        socket.end('{"ok":false}\n', () => socket.destroy());
    } finally {
      clearTimeout(timeout);
    }
  }
  return {
    accept(socket: Socket) {
      if (sessions.size >= max) {
        socket.destroy();
        return;
      }
      const task = handle(socket).finally(() => sessions.delete(socket));
      sessions.set(socket, task);
    },
    async close() {
      for (const socket of sessions.keys()) socket.destroy();
      await Promise.allSettled(sessions.values());
    },
  };
}
export async function serveSandbox(path: string, options: ManagerOptions = {}) {
  const directory = lstatSync(dirname(path));
  if (
    !isAbsolute(path) ||
    Buffer.byteLength(path) > 107 ||
    !directory.isDirectory() ||
    directory.uid !== process.getuid?.() ||
    (directory.mode & 0o077) !== 0
  )
    throw Error(
      "Expected a private, owned runtime directory and absolute Unix socket path",
    );
  const service = manager(options);
  const server = createServer(service.accept);
  server.listen(path);
  await once(server, "listening");
  try {
    chmodSync(path, 0o600);
  } catch (e) {
    server.close();
    throw e;
  }
  return {
    async close() {
      const done = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      await service.close();
      await done;
    },
  };
}
