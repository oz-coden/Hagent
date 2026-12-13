import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { openAI } from "@hargeness/provider-openai";
import { serve } from "./server.mjs";

async function main() {
  const file = resolve(process.argv[2] ?? "apps/development/example.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  const env = process.env;
  config.root = resolve(dirname(file), config.root);
  config.image = env.HARGENESS_IMAGE ?? config.image;
  const api = env.HARGENESS_PROVIDER ?? "demo";
  if (!["demo", "responses", "chat"].includes(api))
    throw Error("Invalid route");
  const route =
    api === "demo"
      ? undefined
      : {
          provider: openAI({ apiKey: env.OPENAI_API_KEY, api }),
          model: env.OPENAI_MODEL,
          retention: ["no-store"],
        };
  if (
    route &&
    (!env.OPENAI_MODEL ||
      !env.OPENAI_API_KEY ||
      env.HARGENESS_EXPORT !== config.id)
  )
    throw Error("Missing export consent");
  const origin = "http://127.0.0.1:" + (env.PORT ?? "8787");
  const app = await serve({
    origin,
    config,
    state: env.HARGENESS_STATE,
    token: env.HARGENESS_SESSION,
    route,
  });
  console.log(origin, config.id, api);
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => void app.close());
}
main().catch(() => {
  console.error(
    "Development startup failed. Check configuration, private state, allowed files, provider and container preflight.",
  );
  process.exitCode = 1;
});
