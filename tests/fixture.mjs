export const who = { principal: "owner", scope: "room", audience: "self" };
export const input = { identity: who, input: "sample" };
export const ok = {
  kind: "turn",
  finish: "stop",
  content: [{ kind: "text", text: "done" }],
  calls: [],
  evidence: { charge: "none", proof: "local" },
};
export const calls = (...items) => ({
  ...ok,
  content: [],
  finish: "calls",
  calls: items,
});
export const call = (id, name = "square", argumentsJson = '{"n":2}') => ({
  id,
  name,
  argumentsJson,
});
export function route(request = async () => ok, id = "mock") {
  return {
    provider: {
      id,
      features: () => ({
        inputs: ["text"],
        tools: true,
        multiple: true,
        choice: ["auto", "named", "required", "none"],
        stream: true,
        retention: ["local"],
        continuation: "replay",
        options: [],
      }),
      request,
    },
    model: "demo",
  };
}
