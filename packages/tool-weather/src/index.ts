import { record, validate, request, number, text } from "./shared.js";
export { openMeteo } from "./open-meteo.js";
import { defineTool } from "@hagent/core";
export interface WeatherInput {
  location: string;
  days?: number;
  mode?: "default" | "refresh" | "no-store";
}
export interface WeatherResult {
  attribution?: string;
  probabilityKind?: "daily-max-precipitation";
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
  readonly probabilityKind?: "daily-max-precipitation";
  run(input: WeatherInput, signal: AbortSignal): Promise<WeatherResult>;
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
      return request(
        "WeatherAPI",
        options.fetch ?? fetch,
        "https://api.weatherapi.com/v1/forecast.json?" + params,
        signal,
        (data) => {
          const location = record(data.location),
            current = record(data.current),
            forecast = record(data.forecast);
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
            condition: text(record(current.condition).text),
            forecast: forecast.forecastday.slice(0, days).map(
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
        },
      );
    },
  };
}
export function weather(service: WeatherProvider) {
  return defineTool<WeatherInput, WeatherResult>({
    name: "get_weather",
    description:
      service.probabilityKind === "daily-max-precipitation"
        ? "Get weather in Celsius. chanceOfRain is the daily maximum precipitation probability (%) including snow. Show the attribution with the forecast."
        : "Get current weather and forecasts in Celsius with daily rain probability (%).",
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
