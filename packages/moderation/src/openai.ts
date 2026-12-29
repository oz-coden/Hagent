import {
  ModerationError,
  type Classifier,
  type Classification,
} from "./types.js";

export interface OpenAIModerationOptions {
  apiKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parse(data: unknown): Classification {
  if (
    !object(data) ||
    !Array.isArray(data.results) ||
    data.results.length !== 1
  )
    throw new TypeError();
  const item: unknown = data.results[0];
  if (
    !object(item) ||
    typeof item.flagged !== "boolean" ||
    !object(item.categories) ||
    !object(item.category_scores)
  )
    throw new TypeError();

  const categories: Record<string, boolean> = Object.create(null);
  const scores: Record<string, number> = Object.create(null);
  const entries = Object.entries(item.categories);
  if (
    !entries.length ||
    entries.length !== Object.keys(item.category_scores).length
  )
    throw new TypeError();
  for (const [name, flag] of entries) {
    const score = item.category_scores[name];
    if (
      !name.trim() ||
      typeof flag !== "boolean" ||
      typeof score !== "number" ||
      !(score >= 0 && score <= 1)
    )
      throw new TypeError();
    categories[name] = flag;
    scores[name] = score;
  }
  if (!item.flagged && entries.some(([, flag]) => flag)) throw new TypeError();
  return { flagged: item.flagged, categories, scores };
}

/** Explicit opt-in to sending text to OpenAI, independent of the chat provider. */
export function openaiModeration({
  apiKey,
  fetch: send = fetch,
  timeoutMs = 10_000,
}: OpenAIModerationOptions): Classifier {
  if (typeof apiKey !== "string" || !apiKey.trim() || /\s/.test(apiKey))
    throw new TypeError("Invalid moderation API key");
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 2_147_483_647
  )
    throw new RangeError("Invalid moderation timeout");
  return async (text, { stage, signal }) => {
    signal.throwIfAborted();
    if (typeof text !== "string" || !text.trim())
      throw new ModerationError(stage, "unsupported");
    const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let status: number | undefined;
    try {
      const response = await send("https://api.openai.com/v1/moderations", {
        method: "POST",
        headers: {
          authorization: "Bearer " + apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "omni-moderation-latest", input: text }),
        signal: combined,
        redirect: "error",
      });
      if (!response.ok) {
        status = response.status;
        await response.body?.cancel();
        throw new Error();
      }
      const data: unknown = await response.json();
      combined.throwIfAborted();
      return parse(data);
    } catch {
      signal.throwIfAborted();
      throw new ModerationError(stage, "unavailable", status);
    }
  };
}
