import { setTimeout as delay } from "node:timers/promises";

const schema = {
  type: "object",
  properties: { n: { type: "number" } },
  required: ["n"],
  additionalProperties: false,
};
export const square = {
  name: "square",
  description: "Square a number",
  version: "1",
  effect: "pure",
  input: schema,
  output: schema,
  async invoke({ n }) {
    return { value: { n: n * n } };
  },
};
export const demo = {
  id: "local.demo",
  features: () => ({
    inputs: ["text"],
    tools: true,
    multiple: false,
    choice: ["none", "auto", "named", "required"],
    stream: true,
    retention: ["local"],
    options: [],
    continuation: "replay",
  }),
  async request(q, io) {
    const evidence = { charge: "none", proof: "offline" };
    const last = q.messages.at(-1);
    let text;
    if (last.role === "tool")
      text =
        last.status === "ok"
          ? "計算結果は " + JSON.parse(last.body).n + " です。"
          : "計算できませんでした。";
    else {
      const input = last.content[0].text;
      if (input === "/wait") await delay(10000, null, { signal: io.signal });
      const match = /^\/square\s+(-?\d+(?:\.\d+)?)$/.exec(input);
      if (match && q.tools.some((t) => t.name === "square"))
        return {
          kind: "turn",
          finish: "calls",
          content: [],
          calls: [
            {
              id: q.attempt,
              name: "square",
              argumentsJson: JSON.stringify({ n: Number(match[1]) }),
            },
          ],
          evidence,
        };
      text =
        "ローカルデモで受信しました。\n" +
        input +
        "\n\n/square 12 で二乗、/wait で中止を試せます。";
    }
    if (q.stream) io.delta(text);
    return {
      kind: "turn",
      finish: "stop",
      content: [{ kind: "text", text }],
      calls: [],
      evidence,
    };
  },
};
