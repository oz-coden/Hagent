import { diagnostic, languageOf, type Language } from "./protocol.js";
import { createConnection, type Socket } from "node:net";
import { isToolError } from "@hagent/core";
import {
  source,
  reject,
  type Runtime,
  type Request,
  type Output,
} from "./runtime.js";

export interface WireLimits {
  sourceUnits?: number;
  sourceBytes?: number;
  frameBytes?: number;
}
function bound(n: number, cap: number) {
  if (!Number.isSafeInteger(n) || n < 1 || n > cap)
    throw RangeError("Invalid sandbox wire limit");
  return n;
}
function send(socket: Socket, payload: unknown, max: number) {
  const line = JSON.stringify(payload) + "\n";
  if (Buffer.byteLength(line) > max)
    reject("FRAME_LIMIT", "Sandbox frame too large");
  socket.write(line);
}
async function* frames(socket: Socket, max: number) {
  let bytes = Buffer.alloc(0);
  for await (const chunk of socket) {
    bytes = Buffer.concat([bytes, chunk]);
    let end: number;
    while ((end = bytes.indexOf(10)) >= 0) {
      if (end >= max) reject("FRAME_LIMIT", "Sandbox frame too large");
      const value = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          bytes.subarray(0, end),
        ),
      );
      bytes = bytes.subarray(end + 1);
      if (!value || typeof value !== "object" || Array.isArray(value))
        reject("PROTOCOL", "Invalid sandbox frame");
      yield value;
    }
    if (bytes.length >= max) reject("FRAME_LIMIT", "Sandbox frame too large");
  }
}
async function exchange(
  path: string,
  limits: Required<WireLimits>,
  language: Language,
  { signal, code, program }: Request,
): Promise<Output> {
  signal.throwIfAborted();
  const max = limits.frameBytes;
  if (program) {
    const data = JSON.stringify(JSON.stringify(program.input));
    code = "const tools=actions,input=JSON.parse(" + data + ");\n" + code;
  }
  source(code);
  if (
    code.length > limits.sourceUnits ||
    Buffer.byteLength(code) > limits.sourceBytes
  )
    reject("INVALID_SOURCE", "Source limit exceeded");
  if (program && language !== "javascript") reject("INVALID_SOURCE","Programs require JavaScript");
  const first = program ? { program: true, code } : language === "javascript" ? {code} : {code, language};
  if (Buffer.byteLength(JSON.stringify(first)) + 1 > max)
    reject("FRAME_LIMIT", "Sandbox frame too large");
  const socket = createConnection({ path });
  socket.on("error", () => {});
  const stop = () => socket.destroy();
  signal.addEventListener("abort", stop, { once: true });
  try {
    send(socket, first, max);
    let next = 1;
    for await (const frame of frames(socket, max)) {
      signal.throwIfAborted();
      if (program && frame.type === "call") {
        if (
          frame.id !== next++ ||
          typeof frame.method !== "string" ||
          !Array.isArray(frame.args)
        )
          reject("PROTOCOL", "Invalid Program request");
        const value = await program.call(frame.method, frame.args);
        signal.throwIfAborted();
        send(socket, { id: frame.id, ok: true, value }, max);
        continue;
      }
      if (frame.ok === false) {
        const d = !program && diagnostic(frame);
        if (d) {
          const at = d.line ? " at line " + d.line + (d.column ? ":" + d.column : "") : "";
          const reason = d.kind === "BigIntMix" ? "TypeError: cannot convert bigint to number. Use matching numeric types, e.g. 36n with 1n" : d.kind ?? d.code;
          reject(d.code, reason + at);
        }
        reject("EXECUTION_FAILED", "Sandbox execution failed");
      }
      if (
        frame.ok !== true ||
        (program ? frame.type !== "result" : frame.type !== undefined)
      )
        reject("PROTOCOL", "Unexpected sandbox response");
      if (program) return { value: frame.value, logs: frame.logs };
      if (typeof frame.result !== "string")
        reject("PROTOCOL", "Invalid code result");
      return { value: frame.result, logs: frame.stdout };
    }
    reject("PROTOCOL", "Sandbox closed before result");
  } catch (error) {
    signal.throwIfAborted();
    if (isToolError(error)) throw error;
    reject("SANDBOX_UNAVAILABLE", "Sandbox connection or protocol failure");
  } finally {
    signal.removeEventListener("abort", stop);
    socket.destroy();
  }
}
/** Connect only to a host-controlled local service. No local evaluation or Shell fallback. */
export function quickJS(socketPath: string, options: WireLimits = {}): Runtime {
  return sandboxClient(socketPath,"javascript",options);
}
export function sandboxClient(socketPath:string, language:Language="javascript", options:WireLimits={}):Runtime {
  languageOf({language});
  if (!socketPath.trim()) throw Error("Expected socket path");
  const limits = {
    sourceUnits: bound(options.sourceUnits ?? 10000, 10000),
    sourceBytes: bound(options.sourceBytes ?? 60000, 60000),
    frameBytes: bound(options.frameBytes ?? 65536, 65536),
  };
  return { execute: (request) => exchange(socketPath, limits, language, request) };
}
