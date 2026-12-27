import { createInterface } from "node:readline";
const schema = {
  type: "object",
  properties: { value: { type: "integer" } },
  required: ["value"],
  additionalProperties: false,
};
const definition = (name) => ({
  name,
  description: "Demo " + name,
  inputSchema: schema,
});
export function reply({ id, method, params }, modern = false) {
  const envelope = { jsonrpc: "2.0", id };
  const info = {
    capabilities: { tools: {} },
    serverInfo: { name: "fixture", version: "1.0.0" },
    instructions: "private instructions",
  };
  if (id === undefined) return;
  switch (method) {
    case "server/discover":
      if (modern)
        return {
          ...envelope,
          result: { ...info, supportedVersions: ["2026-07-28"] },
        };
      break;
    case "initialize":
      return {
        ...envelope,
        result: { ...info, protocolVersion: "2025-11-25" },
      };
    case "tools/list":
      return {
        ...envelope,
        result:
          params?.cursor === "next"
            ? {
                tools: [
                  ...["math_add", "fail", "hang", "big"].map(definition),
                  {
                    name: "unsupported",
                    inputSchema: { type: "object", unknownRule: true },
                  },
                ],
              }
            : { tools: [definition("math.add")], nextCursor: "next" },
      };
    case "tools/call": {
      const value = params.arguments.value + 1;
      if (params.name === "hang") return;
      if (params.name === "fail")
        return {
          ...envelope,
          result: {
            isError: true,
            content: [{ type: "text", text: "secret error" }],
          },
        };
      return {
        ...envelope,
        result: {
          content: [
            {
              type: "text",
              text: params.name === "big" ? "あ".repeat(300) : String(value),
            },
            { type: "image", mimeType: "image/png", data: "YWJj" },
          ],
          structuredContent: { value },
          _meta: { secret: "private metadata" },
        },
      };
    }
  }
  return { ...envelope, error: { code: -32601, message: "Method not found" } };
}
if (import.meta.main) {
  for await (const input of createInterface({ input: process.stdin })) {
    const result = reply(JSON.parse(input));
    if (result) console.log(JSON.stringify(result));
  }
}
