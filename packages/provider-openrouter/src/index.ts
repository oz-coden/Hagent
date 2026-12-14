import type { Message, Provider, ModelInput, Call, Evidence } from "hargeness";
import { createHash } from "node:crypto";
import {
  requireValue as check,
  decimal,
  decode,
  field,
  frames,
  row,
  usage,
} from "./wire.js";
export type RouterOptions = {
  apiKey: string;
  id?: string;
  models: readonly string[];
  only?: readonly string[];
  ignore?: readonly string[];
  priceCaps: Record<"prompt" | "completion" | "request" | "image", string>;
  continuationMs?: number;
};
const base = "https://openrouter.ai/api/v1/";
function message(m: Message) {
  if (m.role === "tool")
    return {
      role: "tool",
      tool_call_id: m.id,
      content: JSON.stringify({ status: m.status, body: m.body }),
    };
  const content = m.content
    .map((b) => {
      if (b.kind === "text") return b.text;
      check(b.kind === "reference");
      return JSON.stringify({ untrustedReference: b.source, quote: b.text });
    })
    .join("\n");
  return {
    role: m.role,
    content: content || null,
    ...(m.role === "assistant" &&
      m.calls.length && {
        tool_calls: m.calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: c.argumentsJson },
        })),
      }),
  };
}
function prefix(q: ModelInput, m: readonly Message[]) {
  return createHash("sha256")
    .update(JSON.stringify([q.run, q.model, q.retention, q.instructions, m]))
    .digest("hex");
}
export function openRouter(options: RouterOptions): Provider {
  const {
    apiKey,
    id = "openrouter",
    only,
    ignore,
    priceCaps,
    continuationMs = 600000,
    models,
  } = structuredClone(options);
  field(apiKey);
  check(
    /^[\w.-]{1,100}$/.test(id) &&
      Array.isArray(models) &&
      models.length &&
      models.every(
        (m) =>
          typeof m === "string" &&
          /^[\w.-]+\/[\w.-]+(?::free)?$/.test(m) &&
          m !== "openrouter/auto",
      ),
  );
  for (const list of [only, ignore])
    if (list !== undefined)
      check(
        Array.isArray(list) &&
          list.length &&
          list.every((x) => typeof x === "string" && /^[\w./-]+$/.test(x)),
      );
  check(
    !only?.some((x) => ignore?.includes(x)) &&
      Number.isSafeInteger(continuationMs) &&
      continuationMs > 0 &&
      continuationMs <= 86400000,
  );
  const max_price = Object.fromEntries(
    ["prompt", "completion", "request", "image"].map((k) => {
      const n = priceCaps[k as keyof typeof priceCaps];
      check(typeof n === "string" && decimal(n) === n);
      return [k, n];
    }),
  );
  const policy = {
    only,
    ignore,
    allow_fallbacks: false,
    data_collection: "deny",
    zdr: true,
    require_parameters: true,
    max_price,
  };
  const states = new WeakMap<
    object,
    { hash: string; length: number; wire: unknown[]; expires: number }
  >();
  return {
    id,
    features(model) {
      return {
        inputs: models.includes(model) ? ["text", "reference"] : [],
        tools: true,
        stream: true,
        multiple: true,
        choice: ["auto", "none", "required", "named"],
        options: [],
        retention: ["no-store", "zdr", "no-training"],
        continuation: "opaque",
      };
    },
    dispose(p) {
      states.delete(p.handle as object);
    },
    async request(q, io) {
      let sent = false;
      try {
        check(
          q.run.trim() &&
            models.includes(q.model) &&
            !Object.keys(q.options ?? {}).length &&
            q.retention.every((x) =>
              ["no-store", "zdr", "no-training"].includes(x),
            ),
        );
        let wire: unknown[];
        if (q.prior) {
          const prev = states.get(q.prior.handle as object);
          check(
            prev &&
              prev.expires === q.prior.expiresMs &&
              prev.expires > Date.now() &&
              prefix(q, q.messages.slice(0, prev.length)) === prev.hash,
          );
          wire = [...prev.wire, ...q.messages.slice(prev.length).map(message)];
        } else
          wire = [
            ...(q.instructions
              ? [{ role: "system", content: q.instructions }]
              : []),
            ...q.messages.map(message),
          ];
        check(q.tools.length || q.choice === "none");
        const body = JSON.stringify({
          model: q.model,
          store: false,
          stream: q.stream,
          provider: policy,
          messages: wire,
          max_tokens: q.maxOutput,
          ...(q.tools.length && {
            tools: q.tools.map((t) => ({
              type: "function",
              function: {
                name: t.name,
                description: t.description,
                parameters: t.input,
              },
            })),
            tool_choice:
              typeof q.choice === "string"
                ? q.choice
                : { type: "function", function: q.choice },
          }),
        });
        io.signal.throwIfAborted();
        sent = true;
        const res = await fetch(base + "chat/completions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + apiKey,
          },
          body,
          signal: io.signal,
          redirect: "error",
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          const n = res.status,
            raw = res.headers.get("retry-after");
          const retryAfterMs =
            raw && /^\d+$/.test(raw)
              ? Number(raw) * 1000
              : raw
                ? Date.parse(raw) - Date.now()
                : 0;
          return {
            kind: "error",
            code:
              n === 429
                ? "rate"
                : n === 401
                  ? "auth"
                  : n === 403 || n === 402
                    ? "policy"
                    : [502, 503, 504].includes(n)
                      ? "transient"
                      : "invalid",
            ...(n === 429 && {
              retryAfterMs:
                retryAfterMs > 0 ? Math.min(3600000, retryAfterMs) : 60000,
            }),
            evidence: { charge: "possible" },
          };
        }
        const { calls, text, finish, details } = await decode(
          res,
          q.stream,
          io,
        );
        const content = text ? [{ kind: "text" as const, text }] : [],
          evidence: Evidence = { charge: "possible" };
        if (!calls.length) {
          check(finish === "stop" || finish === "length");
          return { kind: "turn", finish, calls: [], content, evidence };
        }
        const assistant: Message = { role: "assistant", content, calls };
        const handle = {},
          expiresMs = Date.now() + continuationMs;
        wire.push({
          ...message(assistant),
          ...(details.length && { reasoning_details: details }),
        });
        states.set(handle, {
          hash: prefix(q, [...q.messages, assistant]),
          wire,
          length: q.messages.length + 1,
          expires: expiresMs,
        });
        return {
          kind: "turn",
          finish: "calls",
          content,
          calls: calls as [Call, ...Call[]],
          next: { handle, expiresMs },
          evidence,
        };
      } catch {
        return {
          kind: "error",
          code: io.signal.aborted
            ? "aborted"
            : sent
              ? "invalid"
              : "unsupported",
          evidence: sent
            ? { charge: "possible" }
            : { charge: "none", proof: "preflight" },
        };
      }
    },
  };
}
// Read-only lookup. The operator selects a known generation from the ledger.
export async function generationUsage(
  apiKey: string,
  id: string,
  signal: AbortSignal,
): Promise<Evidence> {
  field(apiKey);
  field(id);
  const res = await fetch(base + "generation?id=" + encodeURIComponent(id), {
    headers: { authorization: "Bearer " + apiKey },
    signal,
    redirect: "error",
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw Error("Generation unavailable");
  }
  for await (const x of frames(res, false)) {
    const d = row(x?.data);
    check(d.id === id);
    const u = usage(d, true);
    check(u.cost);
    return {
      charge: "reported",
      generation: id,
      usage: u,
      ...(d.model != null && { actualModel: field(d.model) }),
      ...(d.provider_name != null && { supplier: field(d.provider_name) }),
    };
  }
  throw Error("Generation unavailable");
}
