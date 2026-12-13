import type { Call, Message, ModelIO } from "hargeness";
import { frames, insist, list, observe, row, string, turn } from "./wire.js";
import { content, output } from "./input.js";
export function chatInput(messages: readonly Message[]) {
  return messages.map((m) => {
    if (m.role === "tool")
      return { role: "tool", tool_call_id: m.id, content: output(m) };
    if (m.role === "user") return { role: m.role, content: content(m.content) };
    return {
      role: m.role,
      content: content(m.content) || null,
      ...(m.calls.length && {
        tool_calls: m.calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: c.argumentsJson },
        })),
      }),
    };
  });
}
export async function chatReply(
  response: Response,
  stream: boolean,
  io: ModelIO,
) {
  const calls: Call[] = [];
  let text = "",
    finish: unknown,
    done = false,
    id: string | undefined;
  for await (const chunk of frames(response, stream)) {
    insist(!done);
    if (!chunk) {
      done = true;
      continue;
    }
    await observe(chunk, io, true);
    id ??= string(chunk.id);
    insist(chunk.id === id);
    const choices = list(chunk.choices);
    if (!choices.length) {
      insist(stream && finish && chunk.usage);
      continue;
    }
    insist(choices.length === 1 && !finish);
    const choice = choices[0]!;
    insist(choice.index === 0);
    const m = row(stream ? choice.delta : choice.message);
    insist(
      (m.role === "assistant" || (stream && m.role === undefined)) &&
        !m.refusal &&
        !m.function_call,
    );
    if (m.content != null) {
      const s = string(m.content, true);
      text += s;
      if (stream) io.delta(s);
    }
    if (m.tool_calls != null) {
      for (const item of list(m.tool_calls)) {
        const index = stream ? item.index : calls.length;
        insist(
          typeof index === "number" &&
            Number.isInteger(index) &&
            index >= 0 &&
            index < 64,
        );
        const f = row(item.function);
        let c = calls[index];
        if (!c) {
          insist(item.type === "function");
          c = calls[index] = {
            id: string(item.id),
            name: string(f.name),
            argumentsJson: "",
          };
        } else
          insist(
            item.id == null &&
              f.name == null &&
              (item.type == null || item.type === "function"),
          );
        if (f.arguments != null) c.argumentsJson += string(f.arguments, true);
      }
    }
    finish = choice.finish_reason ?? undefined;
  }
  insist(!stream || done);
  for (const c of calls) insist(c && c.argumentsJson.trim());
  return turn(text, calls, finish);
}
