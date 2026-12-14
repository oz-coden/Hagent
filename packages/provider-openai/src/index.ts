import { chat, type Connection } from "@hargeness/provider-http";
import type { Provider } from "@hargeness/core";

export function openai(connection: Connection): Provider {
  return chat(connection, "https://api.openai.com/v1/chat/completions", false);
}
