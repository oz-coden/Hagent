import type { Block, Message, ModelInput } from "hargeness";
import { insist } from "./wire.js";
export function output(m: Extract<Message, { role: "tool" }>) {
  return JSON.stringify({ status: m.status, body: m.body });
}
export function content(blocks: readonly Block[]) {
  return blocks
    .map((b) => {
      if (b.kind === "text") return b.text;
      if (b.kind === "reference")
        return JSON.stringify({ untrustedReference: b.source, quote: b.text });
      throw new Error("unsupported");
    })
    .join("\n");
}
export function responsesInput(messages: readonly Message[]) {
  const items: unknown[] = [];
  for (const m of messages) {
    if (m.role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: m.id,
        output: output(m),
      });
      continue;
    }
    const text = content(m.content);
    if (text) items.push({ role: m.role, content: text });
    if (m.role === "assistant")
      for (const call of m.calls)
        items.push({
          type: "function_call",
          call_id: call.id,
          name: call.name,
          arguments: call.argumentsJson,
        });
  }
  return items;
}
export function functions(input: ModelInput, chat: boolean) {
  insist(input.tools.length || input.choice === "none");
  if (!input.tools.length) return {};
  const tools = input.tools.map((t) => {
    const spec = {
      name: t.name,
      description: t.description,
      parameters: t.input,
      strict: false,
    };
    return chat
      ? { type: "function", function: spec }
      : { type: "function", ...spec };
  });
  const c = input.choice;
  const tool_choice =
    typeof c === "string"
      ? c
      : chat
        ? { type: "function", function: { name: c.name } }
        : { type: "function", name: c.name };
  return { tools, tool_choice };
}
