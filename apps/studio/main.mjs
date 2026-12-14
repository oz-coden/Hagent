import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { studio } from "./server.mjs";

async function main() {
  const file = resolve(process.argv[2] ?? "apps/studio/example.json");
  const { projects } = JSON.parse(readFileSync(file, "utf8"));
  const env = process.env;
  for (const p of projects) {
    p.root = resolve(dirname(file), p.root);
    p.image ??= env.HARGENESS_IMAGE;
  }
  const origin = "http://127.0.0.1:" + (env.PORT ?? "8788");
  const app = await studio({
    projects,
    state: env.HARGENESS_STATE,
    token: env.HARGENESS_SESSION,
    credentials: env.OPENAI_API_KEY,
    routerKey: env.OPENROUTER_API_KEY,
    searchKey: env.TAVILY_API_KEY,
    weatherKey: env.OPENWEATHER_API_KEY,
    origin,
  });
  console.log("Studio", origin, projects.map((p) => p.id).join(", "));
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => void app.close());
}
main().catch(() => {
  console.error(
    "Studio startup failed. Check the private state directory, project manifest, models, Docker image and port.",
  );
  process.exitCode = 1;
});
