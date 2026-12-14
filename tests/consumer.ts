import { createAgent, type Provider, type Tool } from "hargeness";
import { webInterface } from "@hargeness/interface-web";
import { terminal } from "@hargeness/interface-cli";
import { openAI } from "@hargeness/provider-openai";

const schema = { type: "object", additionalProperties: false };
const tool: Tool = {
  name: "ping",
  description: "Ping",
  version: "1",
  input: schema,
  output: schema,
  effect: "pure",
  async invoke() {
    return { value: {} };
  },
};
const provider: Provider = {
  id: "example",
  features: () => ({
    tools: true,
    multiple: false,
    inputs: ["text"],
    choice: ["auto", "none"],
    stream: false,
    retention: [],
    continuation: "replay",
    options: [],
  }),
  async request(q) {
    const evidence = { charge: "none" as const, proof: "offline" };
    if (q.messages.at(-1)?.role === "tool")
      return {
        kind: "turn",
        content: [{ kind: "text", text: "OK" }],
        finish: "stop",
        calls: [],
        evidence,
      };
    return {
      kind: "turn",
      finish: "calls",
      calls: [{ name: "ping", id: "one", argumentsJson: "{}" }],
      content: [],
      evidence,
    };
  },
};
const a = createAgent({ provider, model: "echo", tools: [tool] });
try {
  const r = await a.run({ input: "Hello" }).result;
  if (
    r.kind !== "done" ||
    r.text !== "OK" ||
    r.history[2]?.role !== "tool" ||
    r.history[2].status !== "ok"
  )
    throw Error("consumer");
  if (
    typeof webInterface !== "function" ||
    typeof terminal !== "function" ||
    !openAI({ apiKey: "example" }).features("gpt-4.1").tools
  )
    throw Error("exports");
} finally {
  await a.close();
}

import { developmentAgent } from "@hargeness/service-runtime";
import { openStore, type ProjectStore } from "@hargeness/storage-sqlite";
import {
  project,
  workspace,
  type ProjectOptions,
} from "@hargeness/tool-workspace";
if (
  [developmentAgent, openStore, workspace, project].some(
    (f) => typeof f !== "function",
  )
)
  throw Error("development exports");
// Compile against public package exports, including on non-Linux consumers.
const createProject: (
  options: ProjectOptions,
) => Promise<Parameters<typeof developmentAgent>[2]> = project;
const openProjectStore: (
  options: Parameters<typeof openStore>[0],
) => ProjectStore = openStore;

import {
  openRouter,
  generationUsage,
  type RouterOptions,
} from "@hargeness/provider-openrouter";
import { webTools, type WebOptions } from "@hargeness/tool-web";
import type {
  Prices,
  ServiceLimit,
  MemoryPolicy,
} from "@hargeness/storage-sqlite";
import type { Accounting, External, EffectTool } from "hargeness";

const router: (options: RouterOptions) => Provider = openRouter;
const web: (options: WebOptions) => EffectTool[] = webTools;
const services = (
  s: ProjectStore,
  p: Prices,
  l: ServiceLimit,
  m: MemoryPolicy,
) => {
  const accounting: Accounting = s.accounting,
    external: External = s.external;
  const id: string | undefined = s.ledger.report({
    principal: "x",
    scope: "y",
    audience: "self",
  })[0]?.id;
  return {
    id,
    accounting,
    external,
    ledger: s.ledger,
    memory: s.memory,
    services: s.services,
  };
};
if (
  typeof generationUsage !== "function" ||
  web({ allowed: async () => false })[0]?.name !== "web_fetch"
)
  throw Error("Service exports");
