import type { Usage, Evidence, ModelIO, Call } from "hargeness";
export function requireValue(x: unknown): asserts x {
  if (!x) throw Error("Invalid router data");
}
type Row = Record<string, unknown>;
export function row(x: unknown): Row {
  requireValue(x && typeof x === "object" && !Array.isArray(x));
  return x as Row;
}
export function field(x: unknown) {
  requireValue(typeof x === "string" && x.trim() && x.length <= 512);
  return x;
}
function count(n: unknown) {
  if (n == null) return null;
  requireValue(typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
  return n;
}
export function decimal(x: unknown) {
  const s = String(x);
  requireValue(
    (typeof x === "number" || typeof x === "string") &&
      /^(0|[1-9]\d{0,11})(\.\d{1,30})?(e-[1-9]\d?)?$/.test(s),
  );
  const [base, exp] = s.split("e-");
  if (!exp) return s;
  const [a, b = ""] = base!.split(".");
  const digits = a! + b,
    offset = a!.length - Number(exp);
  requireValue(offset <= 0);
  return "0." + "0".repeat(-offset) + digits;
}
export function usage(u: Row, lookup = false): Usage {
  const credit = lookup ? u.total_cost : u.cost;
  const info = (k: string) => (u[k] == null ? {} : row(u[k]));
  const prompt = info("prompt_tokens_details"),
    completion = info("completion_tokens_details");
  const details: Record<string, number> = {};
  for (const [k, n] of Object.entries({
    audio: prompt.audio_tokens,
    image: prompt.image_tokens,
    accepted: completion.accepted_prediction_tokens,
    rejected: completion.rejected_prediction_tokens,
  })) {
    const v = count(n);
    if (v !== null) details[k] = v;
  }
  return {
    input: count(lookup ? u.native_tokens_prompt : u.prompt_tokens),
    output: count(lookup ? u.native_tokens_completion : u.completion_tokens),
    cached: count(lookup ? u.native_tokens_cached : prompt.cached_tokens),
    reasoning: count(
      lookup ? u.native_tokens_reasoning : completion.reasoning_tokens,
    ),
    cost: credit == null ? null : { currency: "USD", amount: decimal(credit) },
    details,
  };
}
// Preserve cost before IEEE-754 conversion, including sub-micro charges.
function parse(s: string) {
  const revive = (k: string, v: unknown, c?: { source?: string }) =>
    typeof v === "number" && (k === "cost" || k === "total_cost")
      ? (c?.source ?? v)
      : v;
  return row(JSON.parse(s, revive));
}
export async function* frames(res: Response, stream: boolean) {
  requireValue(res.body);
  const reader = res.body.getReader(),
    decoder = new TextDecoder("utf8", { fatal: true });
  let bytes = 0,
    buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      requireValue(bytes <= 4194304);
      buf += decoder.decode(value, { stream: true });
      if (stream) {
        let sep;
        while ((sep = /\r?\n\r?\n/.exec(buf))) {
          const data = buf
            .slice(0, sep.index)
            .split(/\r?\n/)
            .filter((x) => x.startsWith("data:"))
            .map((x) => x.slice(5).trimStart())
            .join("\n");
          buf = buf.slice(sep.index + sep[0].length);
          if (data) yield data === "[DONE]" ? null : parse(data);
        }
      }
    }
    buf += decoder.decode();
    if (stream) requireValue(!buf.trim());
    else yield parse(buf);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function decode(res: Response, stream: boolean, io: ModelIO) {
  const calls: Call[] = [],
    details: Row[] = [];
  let generation: string | undefined,
    model: string | undefined,
    supplier: string | undefined,
    finish: unknown,
    nativeFinish: unknown,
    accounted = false,
    text = "",
    done = false;
  for await (const chunk of frames(res, stream)) {
    requireValue(!done);
    if (!chunk) {
      done = true;
      continue;
    }
    const id = field(chunk.id);
    const e: Evidence = { generation: id, charge: "possible" };
    await io.observe(e);
    generation ??= id;
    requireValue(generation === id);
    if (chunk.model != null) {
      model ??= field(chunk.model);
      requireValue(model === chunk.model);
      e.actualModel = model;
    }
    if (chunk.provider != null) {
      supplier ??= field(chunk.provider);
      requireValue(supplier === chunk.provider);
      e.supplier = supplier;
    }
    // OpenRouter repeats the terminal choice in its accounting frame.
    // Never append that delta or treat a second call as accounting.
    if (finish !== undefined) {
      requireValue(
        stream &&
          !accounted &&
          chunk.usage &&
          !chunk.error &&
          Array.isArray(chunk.choices),
      );
      if (chunk.choices.length) {
        const last = row(chunk.choices[0]);
        const delta = row(last.delta);
        requireValue(
          chunk.choices.length === 1 &&
            last.index === 0 &&
            !last.error &&
            last.message == null &&
            last.finish_reason === finish &&
            (last.native_finish_reason ?? null) === nativeFinish &&
            (delta.role == null || delta.role === "assistant") &&
            (delta.content == null || delta.content === "") &&
            Object.entries(delta).every(
              ([k, v]) => k === "role" || k === "content" || v == null,
            ),
        );
      }
      accounted = true;
    }
    if (chunk.usage != null) {
      e.usage = usage(row(chunk.usage));
      e.charge = "reported";
    }
    await io.observe(e);
    requireValue(!chunk.error && Array.isArray(chunk.choices));
    if (accounted) continue;
    requireValue(chunk.choices.length === 1);
    const c = row(chunk.choices[0]);
    requireValue(c.index === 0 && !c.error);
    const m = row(stream ? c.delta : c.message);
    requireValue(
      (m.role === "assistant" || (stream && m.role == null)) &&
        !m.refusal &&
        !m.function_call,
    );
    if (m.content != null) {
      requireValue(typeof m.content === "string");
      text += m.content;
      if (stream) io.delta(m.content);
    }
    if (m.reasoning_details != null) {
      requireValue(Array.isArray(m.reasoning_details));
      for (const d of m.reasoning_details) {
        const part = row(d);
        requireValue(
          [
            "reasoning.text",
            "reasoning.encrypted",
            "reasoning.summary",
          ].includes(String(part.type)),
        );
        const prev = details.at(-1);
        if (
          stream &&
          prev &&
          part.index != null &&
          prev.index === part.index &&
          prev.type === part.type
        ) {
          for (const k of ["text", "data", "summary", "signature"])
            if (part[k] != null) {
              requireValue(typeof part[k] === "string");
              part[k] = String(prev[k] ?? "") + part[k];
            }
          Object.assign(prev, part);
        } else details.push(part);
      }
    }
    if (m.tool_calls != null) {
      requireValue(Array.isArray(m.tool_calls));
      for (const raw of m.tool_calls) {
        const item = row(raw),
          f = row(item.function),
          i = stream ? item.index : calls.length;
        requireValue(
          typeof i === "number" && Number.isInteger(i) && i >= 0 && i < 64,
        );
        let call = calls[i];
        if (!call) {
          requireValue(item.type === "function");
          call = calls[i] = {
            id: field(item.id),
            name: field(f.name),
            argumentsJson: "",
          };
        } else
          requireValue(
            (item.id == null || item.id === call.id) &&
              (f.name == null || f.name === call.name) &&
              (item.type == null || item.type === "function"),
          );
        if (f.arguments != null) {
          requireValue(typeof f.arguments === "string");
          call.argumentsJson += f.arguments;
        }
      }
    }
    finish = c.finish_reason ?? undefined;
    if (finish !== undefined) {
      nativeFinish = c.native_finish_reason ?? null;
      accounted = chunk.usage != null;
    }
  }
  requireValue((!stream || done) && generation && model);
  for (const c of calls)
    requireValue(c && c.argumentsJson.trim() && c.id.length <= 240);
  requireValue(new Set(calls.map((x) => x.id)).size === calls.length);
  if (calls.length) requireValue(finish === "tool_calls");
  else requireValue(text.trim() && (finish === "stop" || finish === "length"));
  return { calls, text, finish, details };
}
