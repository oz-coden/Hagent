import type { ModelIO, Call } from "hargeness";
import {
  frames,
  insist,
  list,
  observe,
  row,
  string,
  turn,
  type Row,
} from "./wire.js";

export async function responsesReply(
  response: Response,
  stream: boolean,
  io: ModelIO,
) {
  let final: Row | undefined,
    id: string | undefined,
    partial = "";
  for await (const event of frames(response, stream)) {
    if (event === null) {
      insist(final);
      break;
    }
    insist(!final);
    if (stream) {
      const type = string(event.type);
      if (event.response) {
        const item = row(event.response);
        await observe(item, io, false);
        id ??= string(item.id);
        insist(item.id === id);
        if (type === "response.completed" || type === "response.incomplete") {
          insist(type === "response." + item.status);
          final = item;
        }
      }
      insist(type !== "error" && type !== "response.failed");
      if (type === "response.output_text.delta") {
        const delta = string(event.delta, true);
        partial += delta;
        io.delta(delta);
      }
    } else {
      await observe(event, io, false);
      final = event;
    }
  }
  insist(final && !final.error);
  const limited = final.status === "incomplete";
  insist(
    limited
      ? row(final.incomplete_details).reason === "max_output_tokens"
      : final.status === "completed",
  );
  const items = list(final.output),
    calls: Call[] = [];
  let text = "";
  for (const item of items) {
    switch (item.type) {
      case "reasoning":
        string(item.encrypted_content);
        break;
      case "message":
        insist(
          item.role === "assistant" &&
            (item.status === "completed" ||
              (limited && item.status === "incomplete")),
        );
        for (const part of list(item.content)) {
          insist(part.type === "output_text");
          text += string(part.text, true);
        }
        break;
      case "function_call":
        insist(
          !limited &&
            (item.status === undefined || item.status === "completed"),
        );
        calls.push({
          id: string(item.call_id),
          name: string(item.name),
          argumentsJson: string(item.arguments),
        });
        break;
      default:
        throw new Error("unsupported item");
    }
  }
  insist(!partial || partial === text);
  const reply = turn(
    text,
    calls,
    limited ? "length" : calls.length ? "tool_calls" : "stop",
  );
  return { items, reply };
}
