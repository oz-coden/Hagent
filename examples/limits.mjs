// Synthetic example. The host supplies validated identities and policy.
import { run } from "@hagent/core";
import { limits } from "@hagent/limits";

export async function sample() {
  const budget = limits({
    rules: {
      host: { concurrent: 4, reserved: { interactive: 1 } },
      chat: { rate: { kind: "sliding", periodMs: 60000, limit: 10 } },
      model: {
        concurrent: 2,
        rate: { kind: "bucket", limit: 20, periodMs: 60000 },
      },
      lookup: { rate: { kind: "fixed", periodMs: 60000, limit: 8 } },
    },
  });
  let round = 0;
  const provider = {
    capabilities: { tools: true, streaming: false },
    generate({ signal }) {
      return budget.run({ keys: ["model"], signal, wait: "queue" }, () => {
        round++;
        return round <= 3
          ? {
              text: "",
              calls: [{ id: String(round), name: "lookup", args: {} }],
            }
          : { text: "done" };
      });
    },
  };
  const result = await budget.run(
    { keys: ["host", "chat"], lane: "interactive", wait: "queue" },
    (signal) =>
      run("sample", {
        model: "synthetic",
        signal,
        provider,
        tools: [
          {
            name: "lookup",
            description: "Lookup",
            parameters: { type: "object" },
            execute: () => "ok",
          },
        ],
        control: (call) =>
          budget.run(
            { keys: [call.call.name], signal: call.signal, wait: "queue" },
            () => call.execute(),
          ),
      }),
  );
  return { result, report: await budget.inspect() };
}
if (import.meta.main) console.table((await sample()).report.limits);
