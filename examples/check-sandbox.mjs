// Run against a host-provisioned QuickJS service. No real weather, model or notification traffic.
import assert from "node:assert/strict";
import { quickJS, execute, programs } from "@hargeness/sandbox";
import { scheduler } from "@hargeness/scheduler";
import { weather } from "@hargeness/tool-weather";
import { run } from "@hargeness/core";
import { registerForecast } from "./scheduled-program.mjs";

const socketPath = process.argv[2];
if (!socketPath) throw Error("Expected a QuickJS Unix socket path");
const runtime = quickJS(socketPath);
assert.equal((await execute(runtime, "globalThis.x=41;x+1")).value, "42");
assert.equal(
  (await execute(runtime, "typeof x + ':' + typeof actions")).value,
  "undefined:undefined",
);
const host = programs(runtime);
const out = await host.run(
  { code: 'log("program");return await agent.run({prompt:"test"})' },
  { agent: { run: () => "ok" } },
);
assert.deepEqual(out, { value: "ok", logs: ["program"] });
let now = 0,
  models = 0,
  calls = 0;
const notifications = [];
const clock = scheduler({ now: () => now, saveOutput: true });
registerForecast({
  clock,
  socketPath,
  weather: weather({
    async run(input) {
      assert.equal(input.location, "Yokohama");
      return {
        forecast: [
          { date: "2026-12-16", chanceOfRain: ++calls === 1 ? 10 : 90 },
        ],
      };
    },
  }),
  generate: async ({ prompt, data }, signal) => {
    const result = await run(prompt + JSON.stringify(data), {
      model: "test",
      signal,
      provider: {
        capabilities: { tools: false, streaming: false },
        async generate() {
          models++;
          return { text: "Rain today" };
        },
      },
    });
    return result.text;
  },
  notify: (text) => notifications.push(text),
  authorize: () => true,
});
const id = clock.schedule({
  type: "forecast",
  every: 10,
  count: 3,
  data: { city: "Yokohama" },
});
for (now = 10; now <= 30; now += 10) {
  clock.tick();
  await clock.idle();
}

assert.deepEqual(
  clock.history(id).map((h) => h.output),
  [false, true, false],
);
assert.deepEqual([calls, models, notifications], [3, 1, ["Rain today"]]);
await clock.stop();
console.log("QuickJS OK: 3 forecasts, 1 generation, 1 notification");
