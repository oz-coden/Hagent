// Optional integration check. Requires the host's QuickJS service.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quickJS } from "@hargeness/sandbox";
import { sqlite } from "@hargeness/storage-sqlite";
import { fixture } from "./forecast-host.mjs";
const runtime = quickJS(process.argv[2] ?? "");
const dir = mkdtempSync(join(tmpdir(), "forecast-integration-"));
let id;
const messages = [];
try {
  for (const [tick, rain, expect] of [
    [10, 10, 0],
    [20, 80, 1],
    [30, 80, 0],
  ]) {
    const db = sqlite(join(dir, "db"));
    let time = tick - 10;
    const h = fixture({
      runtime,
      db,
      now: () => time,
      rain,
      send: (channel, payload) => messages.push({ channel, payload }),
    });
    try {
      id ??= h.add();
      time = tick;
      h.clock.tick(true);
      await h.clock.idle();
      const event = h.clock.history(id).at(-1);
      assert.equal(event.status, "completed", event.error);
      assert.deepEqual(h.stats(), { queries: 1, models: expect });
    } finally {
      await h.clock.stop();
      db.close();
    }
  }
  assert.deepEqual(messages, [
    {
      channel: "room",
      payload: { content: "Rain @everyone", allowedMentions: { parse: [] } },
    },
  ]);
  console.log(
    "QuickJS and SQLite: 3 starts, 1 model request, 1 simulated Discord delivery",
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}

import { programs } from "@hargeness/sandbox";
import { legacyCurrentWeather } from "../examples/weather-compat.mjs";
const legacy = programs(runtime);
const db = sqlite(":memory:");
try {
  const { tool, clock } = fixture({ db, send: assert.fail });
  const code = `
 const result=await actions.call("get_weather",{location:"Yokohama"});
 const condition=result.current?.condition;
 if(condition && condition !== await state.get("last")){
   await notify(condition+" "+result.current.temp_c+" C");
   await state.set("last",condition);
 }
 `;
  const delivered = [];
  const options = { stateKey: "old", notify: (text) => delivered.push(text) };
  await legacy.run({ code }, { ...options, tools: [tool] });
  assert.deepEqual(delivered, []);
  for (let i = 0; i < 2; i++)
    await legacy.run(
      { code },
      { ...options, tools: [legacyCurrentWeather(tool)] },
    );
  assert.deepEqual(delivered, ["rain 9 C"]);
  await clock.stop();
  console.log("Legacy current weather mapping: 1 notification across 2 runs");
} finally {
  db.close();
}
