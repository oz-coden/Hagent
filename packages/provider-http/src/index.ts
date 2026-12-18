import { EventSourceParserStream } from "eventsource-parser/stream";
import type {
  Fields,
  Request,
  Provider,
  Usage,
  Message,
} from "@hagent/core";

import { prepareConnection, type Connection } from "./options.js";
export { prepareConnection, type Connection } from "./options.js";
export function object(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object from model");
  return value as Fields;
}
export function list(value: unknown): Fields[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("Expected an array from model");
  return value.map(object);
}
export function string(value: unknown): string {
  if (typeof value !== "string")
    throw new Error("Expected a string from model");
  return value;
}
export function parse(data: string): Fields {
  try {
    return object(JSON.parse(data));
  } catch {
    throw new Error("Invalid model JSON");
  }
}
export function usage(raw: Fields, keys: [string, string, string]): Usage {
  const result: Usage = { raw };
  const [input, output, total] = keys.map((key) => raw[key]);
  if (typeof input === "number") result.inputTokens = input;
  if (typeof output === "number") result.outputTokens = output;
  if (typeof total === "number") result.totalTokens = total;
  return result;
}

const httpFailure: Record<number, string> = {
  400: "invalid request",
  401: "authentication failed",
  403: "access denied",
  404: "model or endpoint not found",
  429: "rate limit or quota exceeded",
};

export async function* events(
  connection: Connection,
  url: string,
  headers: Record<string, string>,
  body: Fields,
  signal: AbortSignal,
) {
  if (!connection.apiKey?.trim()) throw new Error("Missing API key");
  const response = await (connection.fetch ?? fetch)(url, {
    method: "POST",
    headers: {
      ...connection.headers,
      "content-type": "application/json",
      accept: "text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
    signal,
    redirect: "error",
  });
  if (
    !response.ok ||
    !response.body ||
    !response.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("text/event-stream")
  ) {
    await response.body?.cancel();
    const reason = response.ok
      ? "expected SSE"
      : (httpFailure[response.status] ??
        (response.status >= 500 ? "service error" : "request failed"));
    const id = response.headers.get("x-request-id");
    const trace =
      id && /^[\w.-]{1,128}$/.test(id) && !id.includes(connection.apiKey)
        ? " request_id=" + id
        : "";
    throw new Error(
      new URL(url).hostname + " HTTP " + response.status + " " + reason + trace,
    );
  }
  const reader = response.body
    .pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))
    .pipeThrough(new EventSourceParserStream({ onError: "terminate" }))
    .getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      signal.throwIfAborted();
      if (value.event === "error") throw new Error("Model stream error");
      if (value.data === "[DONE]") {
        yield null;
        return;
      }
      const frame = parse(value.data);
      if (frame.error) throw new Error("Model stream error");
      yield frame;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function message(m: Message, reasoningDetails: boolean) {
  if (m.role === "user")
    return {
      role: m.role,
      content: m.images?.length
        ? [
            { type: "text", text: m.text },
            ...m.images.map((i) => ({
              type: "image_url",
              image_url: { url: "data:" + i.mimeType + ";base64," + i.data },
            })),
          ]
        : m.text,
    };
  if (m.role === "tool")
    return { role: m.role, tool_call_id: m.id, content: m.text };
  return {
    role: m.role,
    content: m.text || null,
    reasoning_details: reasoningDetails
      ? m.metadata?.reasoning_details
      : undefined,
    tool_calls: m.calls?.length
      ? m.calls.map((call) => ({
          type: "function",
          id: call.id,
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        }))
      : undefined,
  };
}
interface Fragment {
  id: string;
  name: string;
  args: string;
}
function collect(chunks: Map<number, Fragment>, delta: Fields) {
  const index = delta.index;
  if (
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    (delta.type != null && delta.type !== "function")
  )
    throw new Error("Invalid tool fragment");
  const item = chunks.get(index) ?? { id: "", name: "", args: "" };
  if (delta.id != null) {
    const id = string(delta.id);
    if (item.id && item.id !== id) throw new Error("Tool ID changed");
    item.id = id;
  }
  const fn = object(delta.function ?? {});
  if (fn.name != null) item.name += string(fn.name);
  if (fn.arguments != null) item.args += string(fn.arguments);
  chunks.set(index, item);
}

export interface ChatRequest extends Request {
  /** Opt in per request to plain, provider-supplied reasoning deltas. */
  onReasoning?(delta: string): void;
}

export interface ChatOptions {
  /** Request usage snapshots through stream_options. Defaults to true. */
  streamUsage?: boolean;
  /** Round-trip reasoning_details in assistant messages. Defaults to false. */
  reasoningDetails?: boolean;
  outputTokenField?: "max_tokens" | "max_completion_tokens";
}

/** Shared Chat Completions wire format. No automatic request retries. */
export function chat(
  connection: Connection,
  url: string,
  {
    streamUsage = true,
    reasoningDetails = false,
    outputTokenField = "max_completion_tokens",
  }: ChatOptions = {},
): Provider & { generate(request: ChatRequest): ReturnType<Provider["generate"]> } {
  connection = prepareConnection(
    { ...connection, endpoint: connection.endpoint ?? url },
    outputTokenField,
  );
  url = connection.endpoint!;
  return {
    capabilities: { streaming: true, tools: true },
    async generate(req: ChatRequest) {
      const { system, model, tools, signal } = req;
      const body = {
        ...connection.parameters,
        model,
        stream: true,
        stream_options: streamUsage ? { include_usage: true } : undefined,
        messages: [
          ...(system ? [{ role: "system", content: system }] : []),
          ...req.messages.map((m) => message(m, reasoningDetails)),
        ],
        tools: tools.length
          ? tools.map((def) => ({ type: "function", function: def }))
          : undefined,
      };
      const chunks = new Map<number, Fragment>();
      const details: Fields[] = [];
      let text = "",
        finish = "",
        done = false;
      for await (const frame of events(
        connection,
        url,
        { authorization: "Bearer " + connection.apiKey },
        body,
        signal,
      )) {
        if (!frame) {
          done = true;
          break;
        }
        if (frame.usage)
          req.onUsage(
            usage(object(frame.usage), [
              "prompt_tokens",
              "completion_tokens",
              "total_tokens",
            ]),
          );
        for (const choice of list(frame.choices)) {
          if (choice.index !== 0 || choice.error)
            throw new Error("Unexpected completion choice");
          const delta = object(choice.delta ?? {});
          const parts = list(delta.tool_calls);
          const content = string(delta.content ?? delta.refusal ?? "");
          // Some services repeat the terminal reason in its final usage chunk.
          if (
            finish &&
            (parts.length ||
              content ||
              (choice.finish_reason && choice.finish_reason !== finish))
          )
            throw new Error("Data after finish");
          const reasoning = delta.reasoning || delta.reasoning_content;
          if (!finish && typeof reasoning === "string" && reasoning)
            req.onReasoning?.(reasoning);
          if (content) {
            text += content;
            req.onText(content);
          }
          if (reasoningDetails) details.push(...list(delta.reasoning_details));
          for (const part of parts) collect(chunks, part);
          if (choice.finish_reason != null)
            finish = string(choice.finish_reason);
        }
      }
      if (!done || finish !== (chunks.size ? "tool_calls" : "stop"))
        throw new Error(
          "Incomplete completion: " + (finish || "missing finish reason"),
        );
      const calls = Array.from({ length: chunks.size }, (_, index) => {
        const item = chunks.get(index);
        if (!item?.id || !item.name) throw new Error("Incomplete tool call");
        return { id: item.id, name: item.name, args: parse(item.args) };
      });
      return {
        text,
        calls,
        ...(details.length && { metadata: { reasoning_details: details } }),
      };
    },
  };
}
