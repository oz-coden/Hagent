import type { Fields, Message, Provider, ToolCall } from "@hargeness/core";
import {
  events,
  prepareConnection,
  list,
  object,
  parse,
  string,
  usage,
  type Connection,
} from "@hargeness/provider-http";

function input(message: Message): Fields[] {
  if (message.role === "tool")
    return [
      {
        type: "function_call_output",
        call_id: message.id,
        output: message.text,
      },
    ];
  if (message.role === "user")
    return [
      {
        role: "user",
        content: message.images?.length
          ? [
              { type: "input_text", text: message.text },
              ...message.images.map((i) => ({
                type: "input_image",
                image_url: "data:" + i.mimeType + ";base64," + i.data,
              })),
            ]
          : message.text,
      },
    ];
  // Replay complete items in order, including encrypted reasoning and message phase.
  if (message.metadata?.openaiOutput)
    return list(message.metadata.openaiOutput);
  return [
    ...(message.text ? [{ role: "assistant", content: message.text }] : []),
    ...(message.calls ?? []).map((call) => ({
      type: "function_call",
      call_id: call.id,
      name: call.name,
      arguments: JSON.stringify(call.args),
    })),
  ];
}

/** Stateless Responses API. Only completed output items become tool calls. */
export function openaiResponses(connection: Connection): Provider {
  connection = prepareConnection(connection, "max_output_tokens");
  return {
    capabilities: { streaming: true, tools: true },
    async generate(req) {
      const body = {
        ...connection.parameters,
        model: req.model,
        stream: true,
        store: false,
        include: ["reasoning.encrypted_content"],
        instructions: req.system,
        input: req.messages.flatMap(input),
        tools: req.tools.length
          ? req.tools.map(({ name, description, parameters }) => ({
              type: "function",
              name,
              description,
              parameters,
              strict: false,
            }))
          : undefined,
      };
      for await (const event of events(
        connection,
        connection.endpoint ?? "https://api.openai.com/v1/responses",
        { authorization: "Bearer " + connection.apiKey },
        body,
        req.signal,
      )) {
        if (!event) break;
        const type = string(event.type);
        if (
          type === "response.output_text.delta" ||
          type === "response.refusal.delta"
        )
          req.onText(string(event.delta));
        if (type === "error") throw new Error("OpenAI Responses stream error");
        if (
          type !== "response.completed" &&
          type !== "response.failed" &&
          type !== "response.incomplete" &&
          type !== "response.cancelled"
        )
          continue;

        const response = object(event.response);
        if (response.usage)
          req.onUsage(
            usage(object(response.usage), [
              "input_tokens",
              "output_tokens",
              "total_tokens",
            ]),
          );
        if (
          type !== "response.completed" ||
          response.status !== "completed" ||
          response.error ||
          response.incomplete_details
        )
          throw new Error("Unsuccessful OpenAI response: " + type);

        const output = list(response.output);
        const calls: ToolCall[] = [];
        let text = "";
        for (const item of output) {
          if (item.status != null && item.status !== "completed")
            throw new Error("Incomplete OpenAI output item");
          if (item.type === "function_call") {
            calls.push({
              id: string(item.call_id),
              name: string(item.name),
              args: parse(string(item.arguments)),
            });
          } else if (item.type === "message") {
            for (const part of list(item.content)) {
              if (part.type === "output_text") text += string(part.text);
              if (part.type === "refusal") text += string(part.refusal);
            }
          }
        }
        return { text, calls, metadata: { openaiOutput: output } };
      }
      throw new Error("Missing response.completed");
    },
  };
}
