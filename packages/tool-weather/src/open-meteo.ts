import { ToolError } from "@hagent/core";
import type { WeatherInput, WeatherResult } from "./index.js";
import { record, number, request, text, validate } from "./shared.js";

const conditions: Record<number, [string, string]> = {
  0: ["Clear", "快晴"],
  1: ["Mostly clear", "晴れ"],
  2: ["Partly cloudy", "晴れ時々曇り"],
  3: ["Overcast", "曇り"],
  45: ["Fog", "霧"],
  48: ["Rime fog", "着氷性の霧"],
  51: ["Light drizzle", "弱い霧雨"],
  53: ["Drizzle", "霧雨"],
  55: ["Dense drizzle", "強い霧雨"],
  56: ["Light freezing drizzle", "弱い着氷性の霧雨"],
  57: ["Freezing drizzle", "着氷性の霧雨"],
  61: ["Light rain", "小雨"],
  63: ["Rain", "雨"],
  65: ["Heavy rain", "大雨"],
  66: ["Light freezing rain", "弱い着氷性の雨"],
  67: ["Heavy freezing rain", "強い着氷性の雨"],
  71: ["Light snow", "小雪"],
  73: ["Snow", "雪"],
  75: ["Heavy snow", "大雪"],
  77: ["Snow grains", "霧雪"],
  80: ["Light showers", "弱いにわか雨"],
  81: ["Showers", "にわか雨"],
  82: ["Violent showers", "激しいにわか雨"],
  85: ["Light snow showers", "弱いにわか雪"],
  86: ["Heavy snow showers", "強いにわか雪"],
  95: ["Thunderstorm", "雷雨"],
  96: ["Thunderstorm with hail", "ひょうを伴う雷雨"],
  97: ["Heavy thunderstorm", "激しい雷雨"],
  99: ["Thunderstorm with heavy hail", "強いひょうを伴う雷雨"],
};
function validCoordinates(lat: number, lon: number) {
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}
function percent(value: unknown) {
  const n = number(value);
  if (n < 0 || n > 100) throw Error();
  return n;
}

export function openMeteo(
  options: {
    fetch?: typeof fetch;
    language?: "en" | "ja";
  } = {},
) {
  const language = options.language ?? "en";
  function condition(value: unknown) {
    const code = number(value);
    if (!Number.isInteger(code)) throw Error();
    return conditions[code]?.[language === "ja" ? 1 : 0] ?? "WMO " + code;
  }
  const probabilityKind = "daily-max-precipitation" as const;
  return {
    id: "open-meteo",
    probabilityKind,
    async run(
      input: WeatherInput,
      signal: AbortSignal,
    ): Promise<WeatherResult> {
      const days = validate(input);
      const transport = options.fetch ?? fetch;
      const query = input.location.trim();
      const pair =
        /^([+-]?(?:\d+\.?\d*|\.\d+))\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+))$/.exec(
          query,
        );
      let place;
      if (pair) {
        const lat = Number(pair[1]),
          lon = Number(pair[2]);
        if (!validCoordinates(lat, lon))
          throw new ToolError({
            code: "INVALID_ARGUMENTS",
            message: "Invalid latitude or longitude",
          });
        place = { lat, lon, location: query, country: "" };
      } else {
        const search = new URLSearchParams({
          name: query,
          count: "1",
          language,
        });
        place = await request(
          "Open-Meteo",
          transport,
          "https://geocoding-api.open-meteo.com/v1/search?" + search,
          signal,
          (data) => {
            if (
              data.results === undefined &&
              typeof data.generationtime_ms === "number"
            )
              return null;
            if (!Array.isArray(data.results)) throw Error();
            if (!data.results.length) return null;
            const first = record(data.results[0]);
            const lat = number(first.latitude),
              lon = number(first.longitude);
            if (!validCoordinates(lat, lon) || !text(first.name).trim())
              throw Error();
            return {
              lat,
              lon,
              location: text(first.name),
              country: text(first.country ?? ""),
            };
          },
        );
        if (!place)
          throw new ToolError({
            code: "LOCATION_NOT_FOUND",
            message: "No matching location",
          });
      }
      const { lat, lon, location, country } = place;
      const params = new URLSearchParams({
        latitude: String(lat),
        longitude: String(lon),
        timezone: "auto",
        forecast_days: String(days),
        current: "temperature_2m,relative_humidity_2m,weather_code",
        daily:
          "temperature_2m_min,temperature_2m_max,precipitation_probability_max,weather_code",
      });
      return request(
        "Open-Meteo",
        transport,
        "https://api.open-meteo.com/v1/forecast?" + params,
        signal,
        (data) => {
          const current = record(data.current),
            daily = record(data.daily);
          const localTime = text(current.time);
          if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(localTime)) throw Error();
          function series(name: string): unknown[] {
            const items = daily[name];
            if (!Array.isArray(items) || items.length !== days) throw Error();
            return items;
          }
          const dates = series("time"),
            lows = series("temperature_2m_min"),
            highs = series("temperature_2m_max"),
            probabilities = series("precipitation_probability_max"),
            codes = series("weather_code");
          return {
            location,
            country,
            localTime: localTime.replace("T", " "),
            temperature: number(current.temperature_2m),
            humidity: percent(current.relative_humidity_2m),
            condition: condition(current.weather_code),
            probabilityKind,
            attribution:
              "Weather data by Open-Meteo https://open-meteo.com/ (adapted, CC BY 4.0 https://creativecommons.org/licenses/by/4.0/)" +
              (pair
                ? ""
                : " · Locations by GeoNames https://www.geonames.org/"),
            forecast: dates.map((value: unknown, i: number) => {
              const date = text(value),
                minC = number(lows[i]),
                maxC = number(highs[i]);
              if (!/^\d{4}-\d\d-\d\d$/.test(date) || minC > maxC) throw Error();
              return {
                date,
                minC,
                maxC,
                chanceOfRain: percent(probabilities[i]),
                condition: condition(codes[i]),
              };
            }),
          };
        },
      );
    },
  };
}
