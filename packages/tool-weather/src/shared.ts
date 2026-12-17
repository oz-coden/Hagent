import { ToolError } from "@hagent/core";
import type { WeatherInput } from "./index.js";

export function validate(input: WeatherInput) {
  const days = input.days ?? 1;
  if (
    !input.location.trim() ||
    !Number.isInteger(days) ||
    days < 1 ||
    days > 14
  )
    throw new ToolError({
      code: "INVALID_ARGUMENTS",
      message: "Expected location and days 1–14",
    });
  return days;
}
export function number(n: unknown) {
  if (typeof n !== "number" || !Number.isFinite(n)) throw Error();
  return n;
}
export function text(s: unknown) {
  if (typeof s !== "string") throw Error();
  return s;
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error();
  return value as Record<string, unknown>;
}

export async function request<T>(
  service: string,
  transport: typeof fetch,
  url: string,
  signal: AbortSignal,
  decode: (data: Record<string, unknown>) => T,
): Promise<T> {
  signal.throwIfAborted();
  let response: Response;
  try {
    response = await transport(url, { signal, redirect: "error" });
  } catch {
    signal.throwIfAborted();
    throw new ToolError({
      code: "WEATHER_NETWORK",
      message: service + " network error",
      outcome: "unknown",
    });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ToolError({
      code: "WEATHER_HTTP",
      message: service + " HTTP " + response.status,
      retryable: response.status === 429 || response.status >= 500,
    });
  }
  try {
    const data = await response.json();

    signal.throwIfAborted();
    return decode(record(data));
  } catch {
    signal.throwIfAborted();
    throw new ToolError({
      code: "WEATHER_RESPONSE",
      message: "Invalid " + service + " response",
    });
  }
}
