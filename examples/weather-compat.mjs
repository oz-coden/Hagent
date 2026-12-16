// Bind only to programs using this particular legacy weather shape.
export function legacyCurrentWeather(tool) {
  return {
    ...tool,
    async execute(input, context) {
      const result = await tool.execute({ days: 2, ...input }, context);
      return {
        ...result,
        current: {
          condition: result.condition,
          temp_c: result.temperature,
          humidity: result.humidity,
        },
      };
    },
  };
}
