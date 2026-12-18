import { fileURLToPath } from "node:url";
export function protocolFiles() {
  return [
    {name:"@hagent/sandbox/package.json",root:fileURLToPath(new URL("../package.json",import.meta.url))},
    {name:"@hagent/sandbox/dist/protocol.js",root:fileURLToPath(import.meta.url)},
  ];
}
export interface WorkerLimits {
  sourceUnits: number;
  sourceBytes: number;
  frameBytes: number;
  memoryBytes: number;
  stackBytes: number;
  cpuMs: number;
  calls: number;
  outputBytes: number;
  logBytes: number;
}
export const defaults: Readonly<WorkerLimits> = Object.freeze({
  sourceUnits: 10000,
  sourceBytes: 60000,
  frameBytes: 65536,
  memoryBytes: 32 * 1024 * 1024,
  stackBytes: 512 * 1024,
  cpuMs: 5000,
  calls: 24,
  outputBytes: 4096,
  logBytes: 12000,
});
export function workerLimits(
  overrides: Partial<WorkerLimits> = {},
): WorkerLimits {
  const limits = { ...defaults, ...overrides };
  for (const [key, n] of Object.entries(limits)) {
    if (
      !Object.hasOwn(defaults, key) ||
      !Number.isSafeInteger(n) ||
      n < (key === "calls" ? 0 : 1) ||
      n > 2147483647
    )
      throw RangeError("Invalid worker limit");
  }
  if (
    limits.frameBytes > defaults.frameBytes ||
    limits.sourceUnits > defaults.sourceUnits ||
    limits.sourceBytes > defaults.sourceBytes ||
    limits.logBytes > defaults.logBytes
  )
    throw RangeError("Protocol maximum exceeded");
  return limits;
}
export type Frame = Record<string, unknown>;
export function encode(frame: Frame, limit: number) {
  const line = JSON.stringify(frame) + "\n";
  if (Buffer.byteLength(line) > limit) throw Error("Frame limit");
  return line;
}
export type Language = "javascript" | "typescript" | "lua";
export function languageOf(frame: Frame): Language {
  const value = frame.language === undefined ? "javascript" : frame.language;
  if (value !== "javascript" && value !== "typescript" && value !== "lua")
    throw Error("Unsupported language");
  if (frame.program && value !== "javascript") throw Error("Programs require JavaScript");
  return value;
}
const reasons = ["TIMEOUT","SYNTAX_ERROR","RUNTIME_ERROR","OUTPUT_LIMIT","SERIALIZATION_ERROR","LANGUAGE_DISABLED"];
const kinds = ["SyntaxError","ReferenceError","TypeError","RangeError","BigIntMix","LuaError","UnsupportedTypeScript"];
export function diagnostic(frame: Frame) {
  if (frame.ok !== false || typeof frame.code !== "string" || !reasons.includes(frame.code)) return;
  const position = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 10001;
  return {
    ok: false, code: frame.code,
    ...(typeof frame.kind === "string" && kinds.includes(frame.kind) && {kind:frame.kind}),
    ...(position(frame.line) && {line:frame.line}),
    ...(position(frame.column) && {column:frame.column}),
  };
}
export function validateRequest(frame: Frame, limits: WorkerLimits) {
  languageOf(frame);
  if (
    typeof frame.code !== "string" ||
    !frame.code.trim() ||
    frame.code.length > limits.sourceUnits ||
    Buffer.byteLength(frame.code) > limits.sourceBytes ||
    (frame.program !== undefined && frame.program !== true) ||
    Object.keys(frame).some((k) => k !== "code" && k !== "program" && k !== "language")
  )
    throw Error("Invalid request");
  encode(frame, limits.frameBytes);
  return { code: frame.code, program: frame.program === true };
}
export async function* frames(
  input: AsyncIterable<Uint8Array>,
  limit: number,
): AsyncGenerator<Frame> {
  let buf = Buffer.alloc(0);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of input) {
    buf = Buffer.concat([buf, chunk]);
    let end;
    while ((end = buf.indexOf(10)) >= 0) {
      if (end >= limit) throw Error("Frame limit");
      const f = JSON.parse(decoder.decode(buf.subarray(0, end)));
      if (!f || typeof f !== "object" || Array.isArray(f))
        throw Error("Invalid frame");
      buf = buf.subarray(end + 1);
      yield f;
    }
    if (buf.length >= limit) throw Error("Frame limit");
  }
  if (buf.length) throw Error("Truncated frame");
}
