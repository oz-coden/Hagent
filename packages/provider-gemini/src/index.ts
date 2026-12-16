import type { Fields, Message, Provider, ToolCall } from "@hargeness/core";
import {
  events,
  prepareConnection,
  list,
  object,
  string,
  usage,
  type Connection,
} from "@hargeness/provider-http";

function contents(messages: readonly Message[]) {
  const result: { role: string; parts: Fields[] }[] = [];
  let responses: Fields[] = [];
  let ids = new Set<string>();
  for (const m of messages) {
    if (m.role === "tool") {
      if (!responses.length) result.push({ role: "user", parts: responses });
      responses.push({
        functionResponse: {
          name: m.name,
          id: ids.has(m.id) ? m.id : undefined,
          response: { output: m.text },
        },
      });
      continue;
    }
    responses = [];
    if (m.role === "user") {
      result.push({
        role: "user",
        parts: [
          { text: m.text },
          ...(m.images ?? []).map((i) => ({
            inlineData: { mimeType: i.mimeType, data: i.data },
          })),
        ],
      });
      continue;
    }
    // Preserve the exact order and boundaries of signed parts, even empty text.
    const parts: Fields[] = m.metadata?.geminiParts
      ? list(m.metadata.geminiParts)
      : [
          ...(m.text ? [{ text: m.text }] : []),
          ...(m.calls?.map((c) => ({
            functionCall: { name: c.name, args: c.args, id: c.id },
          })) ?? []),
        ];
    ids = new Set(
      parts.flatMap((p) =>
        p.functionCall && object(p.functionCall).id != null
          ? [string(object(p.functionCall).id)]
          : [],
      ),
    );
    result.push({ role: "model", parts });
  }
  return result;
}
export function gemini(connection: Connection): Provider {
  connection = prepareConnection(connection, "gemini");
  return {
    capabilities: { streaming: true, tools: true },
    async generate(req) {
      const { system, model, tools, signal } = req;
      const endpoint = (
        connection.endpoint ??
        "https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse"
      ).replaceAll(
        "{model}",
        encodeURIComponent(model.replace(/^models\//, "")),
      );
      const body = {
        ...connection.parameters,
        systemInstruction: system ? { parts: [{ text: system }] } : undefined,
        contents: contents(req.messages),
        tools: tools.length
          ? [
              {
                functionDeclarations: tools.map(
                  ({ name, description, parameters }) => ({
                    name,
                    description,
                    parametersJsonSchema: parameters,
                  }),
                ),
              },
            ]
          : undefined,
      };
      let text = "",
        finish = "";
      const calls: ToolCall[] = [],
        parts: Fields[] = [];
      for await (const frame of events(
        connection,
        endpoint,
        { "x-goog-api-key": connection.apiKey },
        body,
        signal,
      )) {
        if (!frame) break;
        if (frame.usageMetadata)
          req.onUsage(
            usage(object(frame.usageMetadata), [
              "promptTokenCount",
              "candidatesTokenCount",
              "totalTokenCount",
            ]),
          );
        if (frame.promptFeedback && object(frame.promptFeedback).blockReason)
          throw new Error("Blocked prompt");
        for (const candidate of list(frame.candidates)) {
          if ((candidate.index ?? 0) !== 0 || finish)
            throw new Error("Unexpected Gemini candidate");
          for (const part of list(object(candidate.content ?? {}).parts)) {
            parts.push(part);
            if (part.text && !part.thought) {
              const delta = string(part.text);
              text += delta;
              req.onText(delta);
            }
            if (part.functionCall) {
              const fn = object(part.functionCall);
              if (fn.partialArgs != null || fn.willContinue)
                throw new Error("Unsupported partial function arguments");
              calls.push({
                id: fn.id == null ? crypto.randomUUID() : string(fn.id),
                name: string(fn.name),
                args: object(fn.args ?? {}),
              });
            }
          }
          if (candidate.finishReason) finish = string(candidate.finishReason);
        }
      }
      if (finish !== "STOP")
        throw new Error(
          "Incomplete Gemini reply: " + (finish || "missing finish reason"),
        );
      return { text, calls, metadata: { geminiParts: parts } };
    },
  };
}
