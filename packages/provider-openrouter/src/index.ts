import { chat, type Connection } from "@hargeness/provider-http";
import type { Provider } from "@hargeness/core";

export interface Routing {
  zdr?: boolean;
  allow_fallbacks?: boolean;
  require_parameters?: boolean;
  data_collection?: "allow" | "deny";
  order?: readonly string[];
  only?: readonly string[];
  ignore?: readonly string[];
  [field: string]: unknown;
}
export interface OpenRouterOptions extends Connection {
  provider?: Routing;
}

export function openrouter(options: OpenRouterOptions): Provider {
  const { provider, ...connection } = options;
  const routing =
    provider === undefined ? connection.parameters?.provider : provider;
  if (routing !== undefined) {
    if (
      !routing ||
      typeof routing !== "object" ||
      Array.isArray(routing) ||
      ("zdr" in routing && typeof routing.zdr !== "boolean")
    )
      throw new TypeError("Invalid OpenRouter routing options");
  }
  if (provider !== undefined) {
    if (Object.hasOwn(connection.parameters ?? {}, "provider"))
      throw new TypeError("Duplicate OpenRouter routing options");
    connection.parameters = { ...connection.parameters, provider };
  }
  return chat(connection, "https://openrouter.ai/api/v1/chat/completions", {
    streamUsage: false,
    reasoningDetails: true,
    outputTokenField: "max_tokens",
  });
}
