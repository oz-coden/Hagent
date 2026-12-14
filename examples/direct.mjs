import { run } from "@hargeness/core";

// A deterministic provider and an application tool. No credentials or network.
const provider = {
  capabilities: { streaming: false, tools: true },
  async generate({ messages }) {
    const last = messages.at(-1);
    if (last.role === "tool") return { text: last.text };
    return {
      text: "",
      calls: [{ id: "1", name: "upper", args: { text: last.text } }],
    };
  },
};
const upper = {
  name: "upper",
  description: "Convert text to uppercase",
  parameters: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  execute: ({ text }) => text.toUpperCase(),
};
const result = await run("hello", {
  provider,
  model: "local",
  tools: [upper],
  maxTurns: 2,
});
if (result.status !== "completed")
  throw result.error ?? new Error(result.status);
console.log(result.text);
