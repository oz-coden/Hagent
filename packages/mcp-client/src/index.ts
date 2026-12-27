import {
  Client,
  StreamableHTTPClientTransport,
  type Tool as Remote,
} from "@modelcontextprotocol/client";
import type { Fields, Tool } from "@hagent/core";
import { transportFor } from "./transport.js";
import { bind, failed, output } from "./tools.js";

import type { McpTransport, McpSelection, McpOutput } from "./types.js";
export type { McpTransport, McpSelection, McpOutput };
export interface McpOptions {
  transport: McpTransport;
  protocol?: "auto" | "legacy";
  signal?: AbortSignal;
  timeoutMs?: number;
  maxPages?: number;
  messageBytes?: number;
  catalogBytes?: number;
  resultBytes?: number;
}
export interface McpConnection {
  catalog(): { name: string; description: string; inputSchema: Fields }[];
  tools(selection: McpSelection): Tool<Fields, McpOutput>[];
  close(): Promise<void>;
}

/** Owns one SDK client. Discovery alone does not grant the model any tool. */
export async function connectMcp(options: McpOptions): Promise<McpConnection> {
  const {
    protocol = "auto",
    timeoutMs = 30000,
    maxPages = 16,
    messageBytes = 2 * 1024 * 1024,
    catalogBytes = 512 * 1024,
    resultBytes = 65536,
    signal,
  } = options;
  if (
    !["auto", "legacy"].includes(protocol) ||
    [timeoutMs, maxPages, messageBytes, catalogBytes, resultBytes].some(
      (n) => !Number.isSafeInteger(n) || n < 1 || n > 2147483647,
    )
  )
    throw Error("Invalid MCP settings");
  signal?.throwIfAborted();
  const client = new Client(
    { name: "hagent", version: "0.1.0" },
    {
      versionNegotiation: {
        mode: protocol,
        probe: { timeoutMs: Math.min(timeoutMs, 3000) },
      },
      inputRequired: { autoFulfill: false },
      listMaxPages: maxPages,
    },
  );
  const transport = transportFor(options.transport, messageBytes, timeoutMs);
  const lifetime = new AbortController();
  const catalog = new Map<string, Remote>();
  let closing: Promise<void> | undefined;
  const stop = () => {
    signal?.removeEventListener("abort", cancel);
    lifetime.abort();
  };
  const cancel = () => {
    void close().catch(() => {});
  };
  function close() {
    stop();
    return (closing ??= (async () => {
      try {
        if (
          transport instanceof StreamableHTTPClientTransport &&
          transport.sessionId
        )
          await transport.terminateSession();
      } catch {
        /* Session cleanup is best effort after a disconnect. */
      } finally {
        await client.close();
      }
    })());
  }
  client.onclose = stop;
  const startup = AbortSignal.any([
    ...(signal ? [signal] : []),
    AbortSignal.timeout(timeoutMs),
  ]);
  try {
    await client.connect(transport, { signal: startup, timeout: timeoutMs });
    if (!client.getServerCapabilities()?.tools) throw Error();
    const list = await client.listTools(undefined, {
      signal: startup,
      timeout: timeoutMs,
    });
    if (Buffer.byteLength(JSON.stringify(list.tools)) > catalogBytes)
      throw Error();
    for (const remote of list.tools) {
      if (catalog.has(remote.name) || !remote.name.trim()) throw Error();
      catalog.set(remote.name, remote);
    }
    startup.throwIfAborted();
    lifetime.signal.throwIfAborted();
    signal?.addEventListener("abort", cancel, { once: true });
  } catch {
    await close().catch(() => {});
    signal?.throwIfAborted();
    throw Error("MCP connection or tool discovery failed");
  }
  return {
    catalog: () =>
      Array.from(catalog.values(), ({ name, description, inputSchema }) => ({
        name,
        description: description ?? "",
        inputSchema: structuredClone(inputSchema),
      })),
    tools(selection) {
      if (lifetime.signal.aborted) throw Error("MCP connection closed");
      return bind(
        catalog,
        selection,
        lifetime.signal,
        timeoutMs,
        async (remote, args, active) => {
          const result = await client
            .callTool(
              { name: remote.name, arguments: args },
              {
                toolDefinition: remote,
                signal: active,
                timeout: timeoutMs,
              },
            )
            .catch(() =>
              failed(
                "MCP_REQUEST_FAILED",
                "MCP request failed or was interrupted.",
                true,
              ),
            );
          return output(result, resultBytes);
        },
      );
    },
    close,
  };
}
