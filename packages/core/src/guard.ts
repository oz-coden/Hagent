import { createHash } from "node:crypto";
import { createScanner } from "jsonc-parser";
import type { Obj, Message, Block, Identity } from "./types.js";

export class Stop extends Error {
  constructor(
    readonly code: string,
    readonly kind: "failed" | "cancelled" | "timeout" | "pending" = "failed",
  ) {
    super(code);
  }
}
export function check(ok: unknown, code = "invalid"): asserts ok {
  if (!ok) throw new Stop(code);
}
export const valid = (s: unknown): s is string =>
  typeof s === "string" && !!s.trim();
export const nat = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
export function fields(x: object, allowed: string) {
  check(x && Object.keys(x).every((k) => allowed.split(" ").includes(k)));
}
export function freeze<T>(x: T): T {
  if (x && typeof x === "object" && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) freeze(v);
  }
  return x;
}
export function tree(x: unknown, depth = 0): void {
  check(depth <= 32);
  if (
    x === null ||
    typeof x === "boolean" ||
    typeof x === "string" ||
    Number.isFinite(x)
  )
    return;
  check(
    typeof x === "object" &&
      (Array.isArray(x) ||
        Object.getPrototypeOf(x) === Object.prototype ||
        Object.getPrototypeOf(x) === null),
  );
  if (Array.isArray(x)) check(Object.keys(x).length === x.length);
  for (const [k, v] of Object.entries(x)) {
    check(!["__proto__", "constructor", "prototype"].includes(k));
    tree(v, depth + 1);
  }
}
export function obj(x: unknown): asserts x is Obj {
  check(x && typeof x === "object" && !Array.isArray(x));
  tree(x);
  check(Buffer.byteLength(JSON.stringify(x)) <= 1048576);
}
export function parse(s: string) {
  check(typeof s === "string" && s.length <= 24000);
  // Check decoded keys before JSON.parse can collapse duplicates.
  const scan = createScanner(s, true),
    stack: Set<string>[] = [];
  let last = "";
  for (scan.scan(); scan.getTokenLength() !== 0; scan.scan()) {
    const token = scan.getTokenValue();
    const raw = s[scan.getTokenOffset()];
    if (raw === "{" || raw === "[") {
      stack.push(new Set());
      check(stack.length <= 32);
    }
    if (raw === "}" || raw === "]") stack.pop();
    if (raw === '"') last = token;
    if (raw === ":") {
      const keys = stack.at(-1);
      check(keys && !keys.has(last));
      keys.add(last);
    }
  }
  const x: unknown = JSON.parse(s);
  obj(x);
  return freeze(x);
}
export function digest(value: unknown) {
  const s = JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
  return createHash("sha256")
    .update(String(Buffer.byteLength(s)) + ":" + s)
    .digest("hex");
}
export function identity(w: Identity) {
  fields(w, "principal scope audience");
  check([w.principal, w.scope, w.audience].every(valid));
}
export function blocks(b: readonly Block[]) {
  check(Array.isArray(b));
  let bytes = 0;
  for (const x of b) {
    if (x.kind === "text" || x.kind === "reference") {
      fields(x, x.kind === "text" ? "kind text" : "kind text source");
      check(
        typeof x.text === "string" && (x.kind === "text" || valid(x.source)),
      );
    } else {
      fields(x, "kind mime ref digest bytes");
      check(
        ["file", "image"].includes(x.kind) &&
          nat(x.bytes) &&
          [x.ref, x.mime, x.digest].every(valid),
      );
      bytes += x.bytes;
    }
  }
  return bytes;
}
export function validateMessages(messages: readonly Message[]) {
  check(
    messages.length <= 256 &&
      Buffer.byteLength(JSON.stringify(messages)) <= 2097152,
    "limit",
  );
  const ids = new Set<string>(),
    pending: string[] = [];
  let bytes = 0;
  for (const m of messages) {
    if (m.role === "tool") {
      fields(m, "role id status body");
      check(
        valid(m.id) &&
          pending.shift() === m.id &&
          typeof m.body === "string" &&
          ["ok", "failed", "unstarted", "unknown", "withheld"].includes(
            m.status,
          ),
      );
      continue;
    }
    check(!pending.length && (m.role === "assistant" || m.role === "user"));
    bytes += blocks(m.content);
    fields(m, m.role === "assistant" ? "role content calls" : "role content");
    if (m.role === "assistant") {
      check(Array.isArray(m.calls) && m.calls.length <= 64);
      for (const c of m.calls) {
        fields(c, "id name argumentsJson");
        check(
          valid(c.id) &&
            c.id.length <= 240 &&
            !ids.has(c.id) &&
            valid(c.name) &&
            typeof c.argumentsJson === "string",
        );
        ids.add(c.id);
        pending.push(c.id);
      }
    }
  }
  check(!pending.length && bytes <= 8388608);
  return ids;
}
