// This file runs in an isolated extension installation with its own Core.
import { defineTool, ToolError } from "@hargeness/core";
export { ToolError };
export const sample = defineTool({
  name: "sample",
  description: "Double a positive number",
  parameters: {
    type: "object",
    properties: { n: { type: "integer" } },
    required: ["n"],
    additionalProperties: false,
  },
  execute({ n }) {
    if (n <= 0)
      throw new ToolError({
        code: "POSITIVE",
        message: "Expected positive n",
        retryable: false,
      });
    return { value: n * 2 };
  },
});
