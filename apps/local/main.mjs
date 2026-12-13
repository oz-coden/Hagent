import { timingSafeEqual } from "node:crypto";
import { createAgent } from "hargeness";
import { terminal } from "@hargeness/interface-cli";
import { webInterface } from "@hargeness/interface-web";
import { openAI } from "@hargeness/provider-openai";
import { demo, square } from "./demo.mjs";

async function main() {
  const [, , mode, ...args] = process.argv;
  const env = process.env;
  const api = env.HARGENESS_PROVIDER ?? "demo";
  if (
    !["demo", "responses", "chat"].includes(api) ||
    !["web", "cli"].includes(mode)
  )
    return 2;
  const offline = api === "demo";
  if (!offline && (!env.OPENAI_API_KEY || !env.OPENAI_MODEL)) {
    console.error("Set OPENAI_API_KEY and OPENAI_MODEL.");
    return 2;
  }
  const route = offline
    ? { model: "offline", provider: demo }
    : {
        model: env.OPENAI_MODEL,
        provider: openAI({ apiKey: env.OPENAI_API_KEY, api }),
        retention: ["no-store"],
      };
  const who = { scope: "local", principal: "owner", audience: "self" };
  const session = "local";
  const agent = createAgent({
    ...route,
    tools: [square],
    limits: { attempts: 4, maxOutput: 2048 },
  });
  try {
    if (mode === "cli")
      return await terminal(agent, {
        ...who,
        session,
        ...(args.length && { once: args.join(" ") }),
      });
    const secret = env.HARGENESS_SESSION;
    if (!/^[a-zA-Z0-9_-]{32,128}$/.test(secret ?? "")) {
      console.error(
        "Set HARGENESS_SESSION to a fresh random session key (32–128 URL-safe characters).",
      );
      return 2;
    }
    const origin = "http://127.0.0.1:" + (env.PORT ?? "8787");
    const expires = Date.now() + 3600000;
    const server = webInterface({
      origin,
      notice: offline
        ? "ローカルデモ · 外部通信なし"
        : "OpenAI · " +
          route.model +
          " · 本文と会話履歴を外部に送信します（従量課金）",
      authenticate: async (token) =>
        Date.now() < expires &&
        Buffer.byteLength(token) === secret.length &&
        timingSafeEqual(Buffer.from(token), Buffer.from(secret))
          ? who
          : null,
      allowed: async () => Date.now() < expires,
    });
    try {
      await server.start({ agent, session, mode: "preview" });
      console.log(
        origin,
        offline ? "Offline demo" : "OpenAI · " + api + " · " + route.model,
      );
      await new Promise((resolve) => {
        const stop = () => {
          clearTimeout(timeout);
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          resolve();
        };
        const timeout = setTimeout(stop, 3600000);
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      });
    } finally {
      await server.close();
    }
    return 0;
  } finally {
    await agent.close();
  }
}
main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch(() => {
    console.error("Startup failed. Check configuration and port.");
    process.exitCode = 2;
  });
