import { defineTool, ToolError, type Fields, type Tool } from "@hagent/core";
import { Ajv } from "ajv";
import formats from "ajv-formats";
import type {
  CallToolResult,
  Tool as Remote,
} from "@modelcontextprotocol/client";

import type { McpOutput, McpSelection } from "./types.js";
export function failed(code: string, message: string, sent = false): never {
  throw new ToolError({
    code,
    message,
    outcome: sent ? "unknown" : "not-executed",
  });
}

export function output(result: CallToolResult, maxBytes: number): McpOutput {
  if (result.isError)
    failed("MCP_TOOL_ERROR", "MCP tool reported a failure.", true);
  // No resource fetching, base64 data, server metadata or annotations in the prompt.
  const text = result.content.flatMap((item) =>
    item.type === "text" ? [item.text] : [],
  );
  const value = {
    text,
    omitted: result.content.length - text.length,
    ...(result.structuredContent !== undefined && {
      structuredContent: result.structuredContent,
    }),
  };
  if (Buffer.byteLength(JSON.stringify(value)) > maxBytes)
    failed("MCP_RESULT_LIMIT", "MCP result exceeds the byte limit.", true);
  return value;
}

function parameters(input: Remote["inputSchema"]): Fields {
  const schema: Fields = structuredClone(input);
  // Core compiles synchronous draft-07 schemas. Only accept the compatible
  // vocabulary of newer dialects. Never fetch references or silently drop rules.
  if (schema.$schema === "https://json-schema.org/draft/2020-12/schema")
    delete schema.$schema;
  if (
    schema.type !== "object" ||
    schema.$async !== undefined ||
    schema.$id !== undefined
  )
    throw Error("Unsupported MCP input schema");
  const ajv = new Ajv({
    ownProperties: true,
    strictSchema: true,
    strictTypes: false,
    allowMatchingProperties: true,
  });
  formats.default(ajv, { keywords: false });
  try {
    ajv.compile(schema);
  } catch {
    throw Error("MCP input schema is incompatible with Core");
  }
  return schema;
}

export function bind(
  catalog: Map<string, Remote>,
  selection: McpSelection,
  lifetime: AbortSignal,
  timeoutMs: number,
  call: (tool: Remote, args: Fields, signal: AbortSignal) => Promise<McpOutput>,
): Tool<Fields, McpOutput>[] {
  const { namespace, allow, authorize } = selection;
  if (
    !/^[A-Za-z0-9_-]+$/.test(namespace) ||
    typeof namespace !== "string" ||
    !Array.isArray(allow)
  )
    throw Error("Provide an MCP namespace and explicit allow list");
  const names = new Set<string>(),
    selected = new Set<string>();
  return allow.map((item) => {
    const spec = typeof item === "string" ? { name: item } : item;
    const remote = catalog.get(spec.name);
    if (!remote) throw Error("Unknown MCP tool");
    const name =
      namespace + "__" + (spec.as ?? remote.name.replaceAll(".", "_"));
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(name) ||
      names.has(name) ||
      selected.has(remote.name)
    )
      throw Error("Invalid or duplicate MCP name. Set a unique alias.");
    names.add(name);
    selected.add(remote.name);
    return defineTool<Fields, McpOutput>({
      name,
      description: spec.description ?? remote.description ?? remote.name,
      parameters: parameters(remote.inputSchema),
      timeoutMs,
      sideEffect: "unknown",
      cacheable: false,
      async execute(args, context) {
        context.signal.throwIfAborted();
        if (lifetime.aborted) failed("MCP_CLOSED", "MCP connection closed.");
        const signal = AbortSignal.any([context.signal, lifetime]);
        if (authorize) {
          let allowed = false;
          try {
            allowed =
              (await authorize(
                { name: remote.name, args: structuredClone(args) },
                { ...context, signal },
              )) === true;
          } catch {
            /* A policy failure never grants access. */
          }
          context.signal.throwIfAborted();
          if (!allowed) failed("DENIED", "MCP tool denied.");
        }
        if (lifetime.aborted) failed("MCP_CLOSED", "MCP connection closed.");
        return call(remote, args, signal);
      },
    });
  });
}
