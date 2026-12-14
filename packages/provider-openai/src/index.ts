import { createHash } from "node:crypto";
import type { ModelInput, Provider, Reply } from "hargeness";
import { chatInput, chatReply } from "./chat.js";
import { functions, responsesInput } from "./input.js";
import { responsesReply } from "./responses.js";
import { httpError, insist } from "./wire.js";

type Options = {
  apiKey: string;
  api?: "responses" | "chat";
  /** Local lifetime for an opaque continuation, up to one day. */
  continuationMs?: number;
};
type State = {
  prefix: string;
  count: number;
  items: unknown[];
  expires: number;
};
function prefix(q: ModelInput, messages: unknown) {
  return createHash("sha256")
    .update(
      JSON.stringify([q.run, q.model, q.instructions, q.retention, messages]),
    )
    .digest("hex");
}
const supported =
  /^(?:gpt-4\.1(?:-mini|-nano)?|gpt-4o(?:-mini)?|gpt-5(?:-mini|-nano)?|gpt-5\.[124])(?:-\d{4}-\d{2}-\d{2})?$/;
export function openAI({
  apiKey,
  api = "responses",
  continuationMs = 600000,
}: Options): Provider {
  insist(
    Number.isSafeInteger(continuationMs) &&
      continuationMs > 0 &&
      continuationMs <= 86400000,
  );
  insist(apiKey?.trim() && ["chat", "responses"].includes(api));
  const chat = api === "chat";
  const states = new WeakMap<object, State>();
  return {
    id: "openai." + api,
    features(model) {
      return {
        inputs: supported.test(model) ? ["text", "reference"] : [],
        tools: true,
        multiple: true,
        stream: true,
        choice: ["none", "auto", "named", "required"],
        retention: ["no-store"],
        continuation: chat ? "replay" : "opaque",
        options: [],
      };
    },
    dispose(state) {
      states.delete(state.handle as object);
    },
    async request(q, io): Promise<Reply> {
      let sent = false;
      try {
        insist(
          typeof q.run === "string" &&
            q.run.trim() &&
            supported.test(q.model) &&
            !Object.keys(q.options ?? {}).length &&
            q.retention.every((x) => x === "no-store"),
        );
        const spec = {
          model: q.model,
          store: false,
          stream: q.stream,
          ...functions(q, chat),
        };
        const messages = q.messages;
        let items: unknown[] = [];
        if (q.prior) {
          const state = states.get(q.prior.handle as object);
          insist(
            !chat &&
              state &&
              state.expires === q.prior.expiresMs &&
              state.expires > Date.now() &&
              state.prefix === prefix(q, messages.slice(0, state.count)),
          );
          items = [
            ...state.items,
            ...responsesInput(messages.slice(state.count)),
          ];
        } else if (!chat) items = responsesInput(messages);
        const body = chat
          ? {
              ...spec,
              max_completion_tokens: q.maxOutput,
              ...(q.stream && { stream_options: { include_usage: true } }),
              messages: [
                ...(q.instructions
                  ? [{ role: "developer", content: q.instructions }]
                  : []),
                ...chatInput(messages),
              ],
            }
          : {
              ...spec,
              input: items,
              instructions: q.instructions,
              max_output_tokens: q.maxOutput,
              include: ["reasoning.encrypted_content"],
            };
        io.signal.throwIfAborted();
        sent = true;
        const res = await fetch(
          "https://api.openai.com/v1/" +
            (chat ? "chat/completions" : "responses"),
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + apiKey,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
            signal: io.signal,
            redirect: "error",
          },
        );
        if (!res.ok) {
          await res.body?.cancel();
          return httpError(res);
        }
        if (chat) return await chatReply(res, q.stream, io);
        const out = await responsesReply(res, q.stream, io);
        const reply = out.reply;
        if (reply.kind === "turn" && reply.finish === "calls") {
          const handle = {},
            expiresMs = Date.now() + continuationMs;
          const assistant = {
            role: "assistant",
            content: reply.content,
            calls: reply.calls,
          };
          states.set(handle, {
            prefix: prefix(q, [...messages, assistant]),
            count: messages.length + 1,
            expires: expiresMs,
            items: [...items, ...out.items],
          });
          return { ...reply, next: { handle, expiresMs } };
        }
        return reply;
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
