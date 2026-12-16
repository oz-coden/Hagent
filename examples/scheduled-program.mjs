import { programs, quickJS } from "@hargeness/sandbox";

// A trusted host owns the clock, state and selected capabilities.
export function registerForecast({
  clock,
  socketPath,
  weather,
  generate,
  notify,
  authorize,
  stores,
}) {
  const host = programs(quickJS(socketPath), stores);
  host.register(
    "rain",
    `
 const weather = await tools.call("get_weather", {location:input.city,days:1});
 const today=weather.forecast[0];
 const previous=await state.get("date");
 if(today.chanceOfRain>=50 && previous!==today.date){
   const message=await agent.generate({prompt:"Summarize today's rain forecast in one sentence.",data:today});
   await notify(message);
   await state.set("date",today.date);
   return true;
 }
 return false;
 `,
  );
  clock.register("forecast", async ({ taskId, signal, data }) => {
    const result = await host.run(
      { id: "rain" },
      {
        signal,
        input: data,
        stateKey: taskId,
        tools: [weather],
        agent: { generate },
        notify,
        authorize,
      },
    );
    return result.value;
  });
}
