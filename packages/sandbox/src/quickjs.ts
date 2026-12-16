import { createConnection, type Socket } from "node:net";
import { ToolError } from "@hargeness/core";
import {
  source,
  reject,
  type Runtime,
  type Request,
  type Output,
} from "./runtime.js";

const max = 65536;
function send(socket: Socket, payload: unknown) {
  const line = JSON.stringify(payload) + "\n";
  if (Buffer.byteLength(line) > max)
    reject("FRAME_LIMIT", "Sandbox frame too large");
  socket.write(line);
}
async function* frames(socket: Socket) {
  let bytes = Buffer.alloc(0);
  for await (const chunk of socket) {
    bytes = Buffer.concat([bytes, chunk]);
    let end: number;
    while ((end = bytes.indexOf(10)) >= 0) {
      if (end >= max) reject("FRAME_LIMIT", "Sandbox frame too large");
      const value = JSON.parse(bytes.subarray(0, end).toString("utf8"));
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
  { signal, code, program }: Request,
): Promise<Output> {
  signal.throwIfAborted();
  const socket = createConnection({ path });
  socket.on("error", () => {});
  const stop = () => socket.destroy();
  signal.addEventListener("abort", stop, { once: true });
  try {
    // The existing QuickJS worker exposes actions.call. Keep both spellings usable.
    if (program) {
      const data = JSON.stringify(JSON.stringify(program.input));
      const prefix = "const tools=actions,input=JSON.parse(" + data + ");\n";
      send(socket, { program: true, code: source(prefix + code) });
    } else send(socket, { code: source(code) });
    let next = 1;
    for await (const frame of frames(socket)) {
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
        send(socket, { id: frame.id, ok: true, value });
        continue;
      }
      if (frame.ok === false)
        reject("EXECUTION_FAILED", "Sandbox execution failed");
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
    if (error instanceof ToolError) throw error;
    reject("SANDBOX_UNAVAILABLE", "Sandbox connection or protocol failure");
  } finally {
    signal.removeEventListener("abort", stop);
    socket.destroy();
  }
}
/** Connect only to a host-controlled local service. No local evaluation or Shell fallback. */
export function quickJS(socketPath: string): Runtime {
  if (!socketPath.trim()) throw Error("Expected socket path");
  return { execute: (request) => exchange(socketPath, request) };
}
