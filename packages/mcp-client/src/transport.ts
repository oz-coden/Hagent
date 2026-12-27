import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import type { McpTransport } from "./types.js";
export function transportFor(
  config: McpTransport,
  messageBytes: number,
  timeoutMs: number,
) {
  if (config.type === "stdio") {
    if (
      !config.command?.trim() ||
      config.command.includes("\0") ||
      (config.args !== undefined &&
        (!Array.isArray(config.args) ||
          config.args.some((arg) => typeof arg !== "string")))
    )
      throw Error("Invalid MCP executable or arguments");
    return new StdioClientTransport({
      command: config.command,
      args: [...(config.args ?? [])],
      ...(config.cwd !== undefined && { cwd: config.cwd }),
      env: { ...config.env },
      stderr: "ignore",
      maxBufferSize: messageBytes,
    });
  }
  if (config.type !== "http" || !URL.canParse(config.url))
    throw Error("Invalid MCP transport");
  const url = new URL(config.url);
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.hash ||
    !(url.protocol === "https:" || (local && url.protocol === "http:"))
  )
    throw Error(
      "Use HTTPS or loopback HTTP for MCP without embedded credentials",
    );
  const request = config.fetch ?? fetch;
  return new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { ...config.headers } },
    async fetch(input, init) {
      // Keep credentials and requests on the selected origin. Cap the decoded
      // body even for chunked transfers without a Content-Length.
      const target = new URL(input instanceof Request ? input.url : input);
      if (target.origin !== url.origin) throw Error("Unexpected MCP origin");
      const signal =
        init?.method === "DELETE"
          ? AbortSignal.any([
              ...(init.signal ? [init.signal] : []),
              AbortSignal.timeout(timeoutMs),
            ])
          : init?.signal;
      const response = await request(input, {
        ...init,
        signal: signal ?? null,
        redirect: "error",
      });
      if (!response.body) return response;
      let total = 0;
      const limited = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            total += chunk.byteLength;
            if (total > messageBytes)
              throw Error("MCP response byte limit exceeded");
            controller.enqueue(chunk);
          },
        }),
      );
      return new Response(limited, {
        status: response.status,
        headers: response.headers,
      });
    },
  });
}
