import { delivery } from "@hagent/delivery";
import { scheduler } from "@hagent/scheduler";
import { limits } from "@hagent/limits";
import { invokeTool } from "@hagent/core";
import { toolControl } from "@hagent/tool-control";

// The host owns the immutable content and verifies current access before each send.
export function notifications({ store, authorize, manage, send, onEvent }) {
  const budget = limits({ rules: { outbound: { concurrent: 4 } } });
  const { control } = toolControl({
    namespace: "outbound",
    defaults: { resource: (r) => r.call.args.target },
  });
  const queue = delivery({
    store,
    authorize,
    manage,
    adapters: { notify: { send } },
    around(ctx, signal, start) {
      return budget.run({ keys: ["outbound"], wait: "queue", signal }, (slot) =>
        invokeTool(
          {
            name: "deliver",
            description: "Deliver one authorized notification",
            parameters: {
              type: "object",
              properties: { target: { type: "string" } },
              required: ["target"],
            },
            async execute(_, context) {
              await start(context.signal);
              return true;
            },
          },
          { target: ctx.target },
          { signal: slot, control },
        ),
      );
    },
  });
  const clock = scheduler({ onEvent });
  clock.register("dispatch", async ({ signal }) => {
    const failures = await queue.dispatch(signal);
    if (failures.length) throw Error("Delivery dispatch requires inspection");
  });
  return { queue, clock };
}
