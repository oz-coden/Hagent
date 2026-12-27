import type { Fields, ToolContext } from "@hagent/core";
export interface McpOutput {
  text: string[];
  structuredContent?: unknown;
  omitted: number;
}

export interface McpSelection {
  namespace: string;
  allow: readonly (
    string | { name: string; as?: string; description?: string }
  )[];
  authorize?: (
    request: { name: string; args: Fields },
    context: ToolContext,
  ) => boolean | Promise<boolean>;
}

export type McpTransport =
  | {
      type: "stdio";
      command: string;
      args?: readonly string[];
      cwd?: string;
      env?: Readonly<Record<string, string>>;
    }
  | {
      type: "http";
      url: string;
      headers?: Readonly<Record<string, string>>;
      fetch?: typeof fetch;
    };
