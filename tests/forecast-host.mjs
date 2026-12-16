import { scheduler } from "@hargeness/scheduler";
import { createBudget } from "@hargeness/accounting";
import { weather, weatherApi } from "@hargeness/tool-weather";
import { openrouter } from "@hargeness/provider-openrouter";
import { attachForecast } from "../examples/discord-forecast.mjs";
import { sqlite } from "@hargeness/storage-sqlite";

// The deterministic double exchanges the same RPCs as the forecast Program.
const double = {
  async execute({ program: { call, input } }) {
    const {
      forecast: [day],
    } = await call("actions.call", [
      "get_weather",
      { location: input.city, days: 1 },
    ]);
    const previous = await call("state.get", ["date"]);
    if (day.chanceOfRain < 50 || day.date === previous)
      return { value: false, logs: [] };
    await call("notify", [
      await call("agent.generate", [{ prompt: "Forecast", data: day }]),
    ]);
    await call("state.set", ["date", day.date]);
    return { value: true, logs: [] };
  },
};
export function fixture({
  db,
  now,
  allow = () => true,
  send,
  runtime = double,
  modelLimit = 5,
  day = "2026-12-16",
  rain = 90,
}) {
  const clock = scheduler({ store: db.table("jobs"), now, saveOutput: true });
  const budget = createBudget(
    [{ key: "model", limit: modelLimit, unit: "attempts", mode: "reserve" }],
    { store: db.table("budget") },
  );
  let queries = 0,
    models = 0;
  const apiKey = "synthetic";
  const tool = weather(
    weatherApi({
      apiKey,
      fetch: async () => {
        queries++;
        return Response.json({
          location: { name: "Yokohama", country: "Japan", localtime: "07:00" },
          current: { temp_c: 9, humidity: 70, condition: { text: "rain" } },
          forecast: {
            forecastday: [
              {
                date: day,
                day: {
                  mintemp_c: 6,
                  maxtemp_c: 13,
                  daily_chance_of_rain: rain,
                  condition: { text: "rain" },
                },
              },
            ],
          },
        });
      },
    }),
  );
  const provider = openrouter({
    apiKey,
    fetch: async (_, init) => {
      models++;
      if (JSON.parse(init.body).tools?.length)
        throw Error("Unexpected model tools");
      const frame = {
        choices: [
          {
            index: 0,
            delta: { content: "Rain @everyone" },
            finish_reason: "stop",
          },
        ],
      };
      return new Response(
        "data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  const receipts = attachForecast({
    clock,
    db,
    runtime,
    weather: tool,
    provider,
    model: "test",
    budget,
    allow,
    send,
  });
  return {
    clock,
    budget,
    receipts,
    tool,
    stats: () => ({ queries, models }),
    add: () =>
      clock.schedule({
        type: "forecast",
        every: 10,
        overlap: "skip",
        missed: "latest",
        gracePeriod: 86400000,
        data: { city: "Yokohama", channel: "room", owner: "me" },
      }),
  };
}
if (process.argv[2] === "crash-at-send") {
  const db = sqlite(process.argv[3]);
  let time = 0;
  const { add, clock } = fixture({
    db,
    now: () => time,
    send: () => process.kill(process.pid, "SIGKILL"),
  });
  add();
  time = 10;
  clock.tick();
  await clock.idle();
  throw Error("Expected process termination");
}
