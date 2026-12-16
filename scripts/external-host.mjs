import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { ToolError, invokeTool, tryInvokeTool, run } from "@hargeness/core";
const external = await import(pathToFileURL(process.argv[2]).href);
assert.notEqual(external.ToolError, ToolError);
const { sample } = external;
assert.deepEqual(await invokeTool(sample, { n: 3 }), { value: 6 });
const failure = {
  ok: false,
  error: { code: "POSITIVE", message: "Expected positive n", retryable: false },
};
assert.deepEqual(await tryInvokeTool(sample, { n: 0 }), failure);
const result = await run("test", {
  tools: [sample],
  model: "offline",
  toolErrors: "return",
  maxTurns: 2,
  provider: {
    capabilities: { streaming: false, tools: true },
    async generate({ messages }) {
      const last = messages.at(-1);
      if (last.role === "tool") return { text: last.text };
      return { text: "", calls: [{ name: "sample", id: "1", args: { n: 0 } }] };
    },
  },
});
assert.equal(result.status, "completed");
assert.deepEqual(JSON.parse(result.text), failure);
console.log("Verified external Tool with two independent Core installations");
