import test from "node:test";
import assert from "node:assert/strict";
import { invokeTool, tryInvokeTool } from "@hagent/core";
import { openMeteo, weather } from "@hagent/tool-weather";

const forecast = {
  current: {
    time: "2026-01-01T12:15",
    temperature_2m: 0,
    relative_humidity_2m: 60,
    weather_code: 0,
  },
  daily: {
    time: ["2026-01-01", "2026-01-02"],
    temperature_2m_min: [-2, 1],
    temperature_2m_max: [3, 4],
    precipitation_probability_max: [0, 100],
    weather_code: [73, 61],
  },
};
const place = {
  name: "横浜市",
  country: "日本",
  latitude: 35.44,
  longitude: 139.64,
};
test("Open-Meteo resolves names, uses local forecast dates and labels precipitation", async () => {
  const urls = [];
  const tool = weather(
    openMeteo({
      language: "ja",
      fetch: async (url, init) => {
        assert.equal(init.redirect, "error");
        assert.ok(init.signal);
        urls.push(new URL(url));
        return Response.json(
          urls.length === 1 ? { results: [place] } : forecast,
        );
      },
    }),
  );
  const result = await invokeTool(tool, { location: "横浜&city", days: 2 });
  assert.equal(urls.length, 2);
  assert.equal(
    urls[0].origin + urls[0].pathname,
    "https://geocoding-api.open-meteo.com/v1/search",
  );
  assert.deepEqual(Object.fromEntries(urls[0].searchParams), {
    name: "横浜&city",
    language: "ja",
    count: "1",
  });
  assert.equal(
    urls[1].origin + urls[1].pathname,
    "https://api.open-meteo.com/v1/forecast",
  );
  const params = urls[1].searchParams;
  assert.equal(params.get("latitude"), "35.44");
  assert.equal(params.get("longitude"), "139.64");
  assert.equal(params.get("timezone"), "auto");
  assert.equal(params.get("forecast_days"), "2");
  assert.match(params.get("daily"), /precipitation_probability_max/);
  assert.equal(result.location, "横浜市");
  assert.equal(result.country, "日本");
  assert.equal(result.localTime, "2026-01-01 12:15");
  assert.equal(result.condition, "快晴");
  assert.equal(result.temperature, 0);
  assert.equal(result.probabilityKind, "daily-max-precipitation");
  assert.match(result.attribution, /GeoNames/);
  assert.deepEqual(result.forecast[0], {
    date: "2026-01-01",
    minC: -2,
    maxC: 3,
    chanceOfRain: 0,
    condition: "雪",
  });
  assert.equal(result.forecast[1].chanceOfRain, 100);
});
test("coordinates skip geocoding, including zero and negative coordinates", async () => {
  let calls = 0;
  const tool = weather(
    openMeteo({
      fetch: async (url) => {
        calls++;
        assert.equal(new URL(url).searchParams.get("longitude"), "-180");
        return Response.json(forecast);
      },
    }),
  );
  const result = await invokeTool(tool, { location: "0, -180", days: 2 });
  assert.equal(result.condition, "Clear");
  assert.equal(result.country, "");
  assert.doesNotMatch(result.attribution, /GeoNames/);
  for (const location of ["91,0", "0,181"])
    assert.equal(
      (await tryInvokeTool(tool, { location })).error.code,
      "INVALID_ARGUMENTS",
    );
  assert.equal(calls, 1);
});
test("missing locations, invalid series and HTTP errors preserve safe failures", async () => {
  const bad = structuredClone(forecast);
  bad.daily.precipitation_probability_max[0] = null;
  for (const [location, reply, code] of [
    ["test", { results: [] }, "LOCATION_NOT_FOUND"],
    ["test", { generationtime_ms: 1 }, "LOCATION_NOT_FOUND"],
    ["test", { results: [{ ...place, latitude: 123 }] }, "WEATHER_RESPONSE"],
    ["0,0", bad, "WEATHER_RESPONSE"],
    [
      "0,0",
      { ...forecast, daily: { ...forecast.daily, time: [] } },
      "WEATHER_RESPONSE",
    ],
    ["0,0", new Response("private", { status: 429 }), "WEATHER_HTTP"],
  ]) {
    const tool = weather(
      openMeteo({
        fetch: async () =>
          reply instanceof Response ? reply : Response.json(reply),
      }),
    );
    const { error } = await tryInvokeTool(tool, { location, days: 2 });
    assert.equal(error.code, code);
    if (code === "WEATHER_HTTP") assert.equal(error.retryable, true);
    assert.doesNotMatch(JSON.stringify(error), /private/);
  }
});
test("aborted geocoding never starts a forecast", async () => {
  let calls = 0;
  const ac = new AbortController();
  const provider = openMeteo({
    fetch: async () => {
      calls++;
      ac.abort();
      return Response.json({ results: [place] });
    },
  });
  await assert.rejects(provider.run({ location: "test" }, ac.signal), {
    name: "AbortError",
  });
  assert.equal(calls, 1);
});
