import { chat, type Connection } from "@hagent/provider-http";
import type { Provider } from "@hagent/core";
export { openaiResponses } from "./responses.js";

export function openai(connection: Connection): Provider {
  return chat(connection, "https://api.openai.com/v1/chat/completions");
}

export {
  openaiBatch,
  openaiBatchFile,
  type OpenAIBatchInput,
  type OpenAIBatchJob,
  type OpenAIBatchPage,
  type OpenAIBatchRecovery,
  type OpenAIBatchResult,
} from "./batch.js";
