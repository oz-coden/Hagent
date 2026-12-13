import type { Evidence, ModelIO, Usage, Reply, Call } from "hargeness";
export type Row = Record<string, unknown>;
export function insist(x: unknown): asserts x {
  if (!x) throw new Error("invalid");
}
export function row(x: unknown): Row {
  insist(x && typeof x === "object" && !Array.isArray(x));
  return x as Row;
}
export function list(x: unknown): Row[] {
  insist(Array.isArray(x));
  return x.map(row);
}
export function string(x: unknown, empty = false): string {
  insist(typeof x === "string" && (empty || x.trim()));
  return x;
}
export async function observe(raw: Row, io: ModelIO, chat: boolean) {
  const evidence: Evidence = { generation: string(raw.id), charge: "possible" };
  if (typeof raw.model === "string" && raw.model.trim())
    evidence.actualModel = raw.model;
  await io.observe(evidence);
  if (raw.usage != null) {
    const u = row(raw.usage),
      i = chat ? "prompt_tokens" : "input_tokens",
      o = chat ? "completion_tokens" : "output_tokens";
    // Preserve valid counters even if a sibling field invalidates the reply.
    let invalid = false;
    function count(n: unknown) {
      if (n == null) return null;
      if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) return n;
      invalid = true;
      return null;
    }
    function detail(value: unknown, field: string) {
      if (value == null) return null;
      if (typeof value === "object" && !Array.isArray(value))
        return count((value as Row)[field]);
      invalid = true;
      return null;
    }
    const usage: Usage = {
      input: count(u[i]),
      output: count(u[o]),
      cached: detail(u[i + "_details"], "cached_tokens"),
      reasoning: detail(u[o + "_details"], "reasoning_tokens"),
      cost: null,
    };
    if (Object.values(usage).some((n) => n !== null))
      await io.observe({ ...evidence, charge: "reported", usage });
    insist(!invalid);
  }
  insist(raw.model === undefined || evidence.actualModel);
}
export function turn(text: string, calls: Call[], finish: unknown): Reply {
  const content = text ? [{ kind: "text" as const, text }] : [];
  const evidence: Evidence = { charge: "possible" };
  if (calls.length) {
    insist(
      finish === "tool_calls" &&
        calls.length <= 64 &&
        new Set(calls.map((c) => c.id)).size === calls.length &&
        calls.every((c) => c.id.length <= 240),
    );
    return {
      kind: "turn",
      finish: "calls",
      calls: calls as [Call, ...Call[]],
      content,
      evidence,
    };
  }
  insist((finish === "stop" || finish === "length") && text.trim());
  return { kind: "turn", finish, calls: [], content, evidence };
}
export async function* frames(response: Response, stream: boolean) {
  insist(response.body);
  const reader = response.body.getReader(),
    decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "",
    size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      insist(size <= 4 * 1024 * 1024);
      buffer += decoder.decode(value, { stream: true });
      if (stream) {
        let split;
        while ((split = /\r?\n\r?\n/.exec(buffer))) {
          const data = buffer
            .slice(0, split.index)
            .split(/\r?\n/)
            .filter((x) => x.startsWith("data:"))
            .map((x) => x.slice(5).trimStart())
            .join("\n");
          buffer = buffer.slice(split.index + split[0].length);
          if (data) yield data === "[DONE]" ? null : row(JSON.parse(data));
        }
      }
    }
    buffer += decoder.decode();
    if (stream) insist(!buffer.trim());
    else yield row(JSON.parse(buffer));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export function httpError(response: Response): Reply {
  const n = response.status;
  const code =
    n === 429
      ? "rate"
      : n === 401
        ? "auth"
        : n === 403
          ? "policy"
          : [502, 503, 504].includes(n)
            ? "transient"
            : "invalid";
  const raw = response.headers.get("retry-after");
  let retryAfterMs = 60000;
  if (raw && /^\d+$/.test(raw) && Number(raw) > 0)
    retryAfterMs = Math.min(Number(raw) * 1000, 3600000);
  else if (raw && /[a-z]/i.test(raw) && Number.isFinite(Date.parse(raw)))
    retryAfterMs = Math.max(
      5000,
      Math.min(3600000, Date.parse(raw) - Date.now()),
    );
  return {
    kind: "error",
    code,
    ...(code === "rate" && { retryAfterMs }),
    evidence: { charge: "possible" },
  };
}
