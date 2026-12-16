import { run } from "@hargeness/core";
import { registerForecast } from "./scheduled-program.mjs";

// One writer. Only a trusted host can populate the forecast schedule and routing data.
export function attachForecast({
  clock,
  db,
  runtime,
  weather,
  provider,
  model,
  budget,
  allow,
  send,
}) {
  const deliveries = db.table("forecast-deliveries");
  const receipt = ({ taskId, data }, date) =>
    JSON.stringify([taskId, data.owner, data.channel, date]);
  const pending = new WeakMap();
  registerForecast({
    clock,
    runtime,
    weather,
    stores: { state: db.table("forecast-state") },
    async authorize({ method, args }, signal, event) {
      if ((await allow(event.data, method, signal)) !== true) return false;
      if (method === "actions.call")
        return (
          args[0] === "get_weather" && args[1]?.location === event.data.city
        );
      return true;
    },
    async generate({ prompt, data }, signal, event) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(data?.date))
        throw Error("Invalid forecast date");
      const key = receipt(event, data.date);
      if (deliveries.get(key))
        throw Error("Delivery already attempted; check receipt");
      signal.throwIfAborted();
      const hold = budget.reserve({ model: 1 });
      if (!hold.ok) throw Error("Model quota exhausted");
      try {
        const result = await run(prompt + "\n" + JSON.stringify(data), {
          model,
          provider,
          signal,
          maxTurns: 1,
          maxCalls: 0,
        });
        if (result.status !== "completed")
          throw Error("Forecast generation failed");
        pending.set(event, key);
        return result.text;
      } finally {
        budget.settle(hold.id, { model: 1 });
      }
    },
    async notify(content, signal, event) {
      const key = pending.get(event);
      if (!key || deliveries.get(key)) throw Error("Delivery not authorized");
      signal.throwIfAborted();
      const row = { execution: event.id, channel: event.data.channel };
      // Missing acknowledgement is ambiguous, including a crash immediately after dispatch.
      deliveries.set(key, { ...row, status: "unknown" });
      try {
        await send(
          row.channel,
          { content, allowedMentions: { parse: [] } },
          signal,
        );
      } catch {
        throw Error("Unknown delivery outcome");
      }
      deliveries.set(key, { ...row, status: "sent" });
    },
  });
  return deliveries;
}
