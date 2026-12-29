import type { Message, Provider } from "@hagent/core";

export { openaiModeration } from "./openai.js";
export type { OpenAIModerationOptions } from "./openai.js";

export * from "./types.js";
import {
  ModerationError,
  type Classifier,
  type Context,
  type Decision,
  type Policy,
} from "./types.js";

export interface ModerationOptions {
  classify: Classifier;
  decide?: Policy;
  /** Only exclude completed history already approved by this host. */
  history?: "all" | "trusted";
}

async function check(
  text: string,
  context: Context,
  options: ModerationOptions,
) {
  const { signal, stage } = context;
  signal.throwIfAborted();
  let decision: Decision;
  try {
    const result = await options.classify(text, { ...context });
    signal.throwIfAborted();
    if (typeof result?.flagged !== "boolean") throw new TypeError();
    decision = options.decide
      ? await options.decide(result, { ...context })
      : result.flagged
        ? "block"
        : "allow";
  } catch (error) {
    signal.throwIfAborted();
    const status = error instanceof ModerationError ? error.status : undefined;
    throw new ModerationError(stage, "unavailable", status);
  }
  signal.throwIfAborted();
  if (decision !== "allow")
    throw new ModerationError(
      stage,
      decision === "review" || decision === "block" ? decision : "unavailable",
    );
}

// Snapshot the exact text being sent before awaiting a remote classifier.
// Opaque provider metadata can contain unmoderated content.
function snapshot(message: Message): Message {
  const { text, role } = message;
  if (typeof text === "string") {
    if (role === "user" && !message.images?.length)
      return message.additional
        ? { role, text, additional: true }
        : { role, text };
    if (role === "assistant" && !message.calls?.length) return { role, text };
  }
  throw new ModerationError("input", "unsupported");
}

/** Text-only. Core emits the approved final answer once, after generate returns. */
export function moderateText(
  provider: Provider,
  options: ModerationOptions,
): Provider {
  const { classify, decide, history = "all" } = options;
  if (
    typeof classify !== "function" ||
    (decide !== undefined && typeof decide !== "function") ||
    (history !== "all" && history !== "trusted")
  )
    throw new TypeError("Invalid moderation options");
  const policy = decide ? { classify, decide } : { classify };

  return {
    capabilities: { tools: false, streaming: false },
    async generate({ model, system, signal, messages, tools, onUsage }) {
      signal.throwIfAborted();
      if (tools.length || messages.at(-1)?.role !== "user")
        throw new ModerationError("input", "unsupported");
      const copy = messages.map(snapshot);
      const start =
        history === "trusted"
          ? copy.findLastIndex((message) => message.role === "assistant") + 1
          : 0;
      const input = copy
        .slice(start)
        .map((message) => message.text)
        .join("\n");
      if (!input.trim()) throw new ModerationError("input", "unsupported");
      await check(input, { stage: "input", signal }, policy);
      signal.throwIfAborted();

      // Do not forward onText, provider-specific reasoning callbacks or raw usage.
      const reply = await provider.generate({
        model,
        system,
        signal,
        messages: copy,
        tools: [],
        onText() {},
        onUsage({ inputTokens, outputTokens, totalTokens }) {
          onUsage({
            ...(inputTokens !== undefined && { inputTokens }),
            ...(outputTokens !== undefined && { outputTokens }),
            ...(totalTokens !== undefined && { totalTokens }),
          });
        },
      });
      signal.throwIfAborted();
      const { text } = reply;
      if (reply.calls?.length || typeof text !== "string" || !text.trim())
        throw new ModerationError("output", "unsupported");
      await check(text, { stage: "output", signal }, policy);
      signal.throwIfAborted();
      return { text };
    },
  };
}
