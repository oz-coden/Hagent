import { programs, quickJS } from "@hagent/sandbox";

// A trusted host owns the clock, state and selected capabilities.
export function registerForecast({
  clock,
  socketPath,
  runtime,
  weather,
  generate,
  notify,
  authorize,
  control,
  onMeasure,
  maxNotificationCharacters,
  stores,
}) {
  const host = programs(runtime ?? quickJS(socketPath), stores);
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
  clock.register("forecast", async ({ id, taskId, signal, data }) => {
    const context = { id, taskId, data: structuredClone(data) };
    const result = await host.run(
      { id: "rain" },
      {
        signal,
        input: data,
        stateKey: taskId,
        tools: [weather],
        control,
        onMeasure,
        maxNotificationCharacters,
        agent: {
          generate: (request, active) => generate(request, active, context),
        },
        notify: (message, active) => notify(message, active, context),
        authorize: (access, active) =>
          authorize ? authorize(access, active, context) : true,
      },
    );
    return result.value;
  });
}
