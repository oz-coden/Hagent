// Compiled against installed archives with no ambient Node.js types.
import { run, type Provider, type Tool } from "@hargeness/core";
import { cli } from "@hargeness/interface-cli";
import { openai, openaiResponses } from "@hargeness/provider-openai";
import { openrouter } from "@hargeness/provider-openrouter";
import { gemini } from "@hargeness/provider-gemini";
import { shell } from "@hargeness/tool-shell";
import { discoverSkills, skillTool } from "@hargeness/skills";

import { serveWeb, type Conversation } from "@hargeness/interface-web";
import { accounting, type Charge } from "@hargeness/accounting";
import { memory, memoryTools, type MemoryEntry } from "@hargeness/memory";
import { sqlite } from "@hargeness/storage-sqlite";

export async function checkTypes() {
  const providers: Provider[] = [
    openai,
    openaiResponses,
    openrouter,
    gemini,
  ].map((create) => create({ apiKey: "test" }));
  const tools: Tool[] = [
    shell({ env: { LANG: "C", OPTIONAL: undefined } }),
    skillTool(await discoverSkills("skills", ["review-tests"])),
  ];
  for (const provider of providers) {
    const options = { provider, model: "test", tools };
    const result = await run("first", options);
    await cli("next", { ...options, history: result.messages });
  }
}

export async function extensions(provider: Provider) {
  const db = sqlite(":memory:");
  const ledger = accounting(db.table<Charge>("charges"));
  const notes = memory({ scope: "a" }, db.table<MemoryEntry>("notes"));
  const web = await serveWeb({
    store: db.table<Conversation>("web"),
    agent({ taskId, publish }) {
      publish("hello.txt", "Hello");
      return {
        model: "test",
        provider: ledger.wrap(provider, {
          limits: [{ key: taskId, calls: 2 }],
        }),
        tools: memoryTools(notes, ["search"]),
      };
    },
  });
  await web.close();
  db.close();
}

import { scheduler, type Job } from "@hargeness/scheduler";
import { turn, scheduleTools } from "@hargeness/turns";
import { createDiscordInterface } from "@hargeness/interface-discord";
import { session } from "@hargeness/interface-cli";
export function phaseThree(agent: Parameters<typeof session>[0]["agent"]) {
  const db = sqlite(":memory:");
  const clock = scheduler({ store: db.table<Job>("jobs") });
  const tools = scheduleTools(clock, ["list"], () => true);
  const state = turn("hello", { maxResumes: 1 });
  return { state, tools, session: session({ agent }), createDiscordInterface };
}
