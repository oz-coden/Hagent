import { defineTool, ToolError } from "@hargeness/core";
export interface WeatherInput {
  location: string;
  days?: number;
  mode?: "default" | "refresh" | "no-store";
}
export interface WeatherResult {
  location: string;
  country: string;
  localTime: string;
  temperature: number;
  humidity: number;
  condition: string;
  forecast: {
    date: string;
    minC: number;
    maxC: number;
    chanceOfRain: number;
    condition: string;
  }[];
}
export interface WeatherProvider {
  run(input: WeatherInput, signal: AbortSignal): Promise<WeatherResult>;
}
function validate(input: WeatherInput) {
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
function number(n: unknown) {
  if (typeof n !== "number" || !Number.isFinite(n)) throw Error();
  return n;
}
function text(s: unknown) {
  if (typeof s !== "string") throw Error();
  return s;
}
export function weatherApi(options: {
  apiKey: string;
  fetch?: typeof fetch;
  language?: string;
}) {
  if (!options.apiKey.trim()) throw Error("Missing API key");
  return {
    id: "weatherapi",
    async run(
      input: WeatherInput,
      signal: AbortSignal,
    ): Promise<WeatherResult> {
      const days = validate(input);
      const params = new URLSearchParams({
        key: options.apiKey,
        q: input.location,
        days: String(days),
      });
      if (options.language) params.set("lang", options.language);
      signal.throwIfAborted();
      let response: Response;
      try {
        response = await (options.fetch ?? fetch)(
          "https://api.weatherapi.com/v1/forecast.json?" + params,
          { signal, redirect: "error" },
        );
      } catch {
        signal.throwIfAborted();
        throw new ToolError({
          code: "WEATHER_NETWORK",
          message: "WeatherAPI network error",
          outcome: "unknown",
        });
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new ToolError({
          code: "WEATHER_HTTP",
          message: "WeatherAPI HTTP " + response.status,
          retryable: response.status === 429 || response.status >= 500,
        });
      }
      try {
        const { location, current, forecast } = await response.json();
        signal.throwIfAborted();
        if (
          !Array.isArray(forecast.forecastday) ||
          !forecast.forecastday.length
        )
          throw Error();
        return {
          location: text(location.name),
          country: text(location.country),
          localTime: text(location.localtime),
          temperature: number(current.temp_c),
          humidity: number(current.humidity),
          condition: text(current.condition.text),
          forecast: forecast.forecastday
            .slice(0, days)
            .map(
              ({
                date,
                day,
              }: {
                date: unknown;
                day: {
                  mintemp_c: unknown;
                  maxtemp_c: unknown;
                  daily_chance_of_rain: unknown;
                  condition: { text: unknown };
                };
              }) => ({
                date: text(date),
                minC: number(day.mintemp_c),
                maxC: number(day.maxtemp_c),
                chanceOfRain: number(day.daily_chance_of_rain),
                condition: text(day.condition.text),
              }),
            ),
        };
      } catch {
        signal.throwIfAborted();
        throw new ToolError({
          code: "WEATHER_RESPONSE",
          message: "Invalid WeatherAPI response",
        });
      }
    },
  };
}
export function weather(service: WeatherProvider) {
  return defineTool<WeatherInput, WeatherResult>({
    name: "get_weather",
    description:
      "Get current weather and forecasts in Celsius with daily rain probability (%).",
    parameters: {
      type: "object",
      properties: {
        location: { type: "string", minLength: 1 },
        days: { type: "integer", minimum: 1, maximum: 14 },
        mode: { enum: ["default", "refresh", "no-store"] },
      },
      required: ["location"],
      additionalProperties: false,
    },
    cacheable: true,
    sideEffect: "read",
    timeoutMs: 15000,
    execute(input, { signal }) {
      validate(input);
      return service.run(input, signal);
    },
  });
}
