import { isDeepStrictEqual } from "node:util";
import type { Fields } from "@hargeness/core";

export interface Connection {
  apiKey: string;
  fetch?: typeof fetch;
  headers?: Readonly<Record<string, string>>;
  endpoint?: string;
  temperature?: number;
  maxOutputTokens?: number;
  parameters?: Readonly<Fields>;
}

const protectedHeaders = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "content-type",
  "accept",
  "content-length",
  "transfer-encoding",
  "host",
  "connection",
  "cookie",
]);
const managed = new Set([
  "model",
  "models",
  "messages",
  "tools",
  "functions",
  "stream",
  "streamoptions",
  "n",
  "system",
  "systeminstruction",
  "contents",
  "input",
  "instructions",
  "include",
  "store",
  "previousresponseid",
  "conversation",
  "background",
  "apikey",
  "authorization",
]);
function jsonFields(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("Expected JSON object for provider options");
  try {
    const copy = JSON.parse(JSON.stringify(value));
    if (isDeepStrictEqual(copy, value)) return copy;
  } catch {
    /* Never include input values in diagnostics. */
  }
  throw new TypeError("Expected JSON-compatible provider options");
}

/** Validate and snapshot host options once, outside the generation loop. */
export function prepareConnection(
  options: Connection,
  format:
    "max_completion_tokens" | "max_tokens" | "max_output_tokens" | "gemini",
): Connection {
  if (
    options.headers !== undefined &&
    (!options.headers ||
      typeof options.headers !== "object" ||
      ![null, Object.prototype].includes(
        Object.getPrototypeOf(options.headers),
      ))
  )
    throw new TypeError("Expected a record of provider headers");
  const headers: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    const name = key.toLowerCase();
    if (
      protectedHeaders.has(name) ||
      Object.hasOwn(headers, name) ||
      typeof value !== "string" ||
      !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) ||
      /[^\t\x20-\x7e\x80-\xff]/.test(value)
    )
      throw new TypeError("Invalid, duplicate or reserved provider header");
    headers[name] = value;
  }
  const { temperature, maxOutputTokens, endpoint } = options;
  if (endpoint !== undefined) {
    if (typeof endpoint !== "string" || !URL.canParse(endpoint))
      throw new TypeError("Invalid provider endpoint");
    const url = new URL(endpoint);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.username ||
      url.password ||
      url.hash ||
      url.host.includes("{") ||
      url.host.includes("}")
    )
      throw new TypeError(
        "Expected HTTPS or a loopback HTTP endpoint without credentials or fragment",
      );
  }
  if (
    temperature !== undefined &&
    (!Number.isFinite(temperature) || temperature < 0)
  )
    throw new RangeError("Invalid temperature");
  if (
    maxOutputTokens !== undefined &&
    (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1)
  )
    throw new RangeError("Invalid output token limit");
  const parameters = jsonFields(
    options.parameters === undefined ? {} : options.parameters,
  );
  for (const name of Object.keys(parameters)) {
    const normalized = name.replaceAll("_", "").toLowerCase();
    if (managed.has(normalized) || name === "__proto__" || name === "toJSON")
      throw new TypeError("Reserved provider parameter");
  }
  const gemini = format === "gemini";
  const config = gemini
    ? jsonFields(
        parameters.generationConfig === undefined
          ? {}
          : parameters.generationConfig,
      )
    : parameters;
  if (
    gemini &&
    ("generation_config" in parameters ||
      "candidateCount" in config ||
      "candidate_count" in config)
  )
    throw new TypeError("Use generationConfig with a single candidate");
  if (temperature !== undefined) {
    if ("temperature" in config) throw new TypeError("Duplicate temperature");
    config.temperature = temperature;
  }
  if (maxOutputTokens !== undefined) {
    if (
      [
        "max_tokens",
        "max_completion_tokens",
        "max_output_tokens",
        "maxOutputTokens",
      ].some((key) => Object.hasOwn(config, key))
    )
      throw new TypeError("Duplicate output token limit");
    config[format === "gemini" ? "maxOutputTokens" : format] = maxOutputTokens;
  }
  if (gemini && Object.keys(config).length)
    parameters.generationConfig = config;
  return { ...options, headers, parameters };
}
