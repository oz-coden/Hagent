import { chat, type Connection } from "@hargeness/provider-http";
import type { Provider } from "@hargeness/core";

export function openrouter(connection: Connection): Provider {
  return chat(connection, "https://openrouter.ai/api/v1/chat/completions", {
    streamUsage: false,
    reasoningDetails: true,
  });
}
