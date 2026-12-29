// Compiled against installed archives with no ambient Node.js types.
import { manager } from "@hagent/sandbox-manager";
import { workerLimits } from "@hagent/sandbox-quickjs";
import { delivery } from "@hagent/delivery";
import { limits } from "@hagent/limits";
import { run, type Provider, type ToolList } from "@hagent/core";
import { toolControl } from "@hagent/tool-control";
import { cli } from "@hagent/interface-cli";
import { openai, openaiResponses, openaiBatch, openaiBatchFile, type OpenAIBatchInput } from "@hagent/provider-openai";
import { openrouter } from "@hagent/provider-openrouter";
import { moderateText, openaiModeration } from "@hagent/moderation";
import { gemini } from "@hagent/provider-gemini";
import { fileTools, readOperations, writeOperations } from "@hagent/tool-files";
import { connectMcp } from "@hagent/mcp-client";
import { shell } from "@hagent/tool-shell";
import { discoverSkills, skillTool } from "@hagent/skills";

import { serveWeb, webAdmin, type Conversation } from "@hagent/interface-web";
import { accounting, userLimits, type Charge } from "@hagent/accounting";
import { memory, memoryTools, type MemoryEntry } from "@hagent/memory";
import { sqlite } from "@hagent/storage-sqlite";

import {
  accountLinks,
  identity,
  type State as IdentityState,
} from "@hagent/identity";
import { scopes } from "@hagent/scope";
import {
  workspace,
  instructions,
  compose,
  type Instruction,
} from "@hagent/instructions";
export async function checkExtensions(url: string) {
  const files = await fileTools({
    root: ".",
    operations: [...readOperations, ...writeOperations],
  });
  const [, read] = files;
  const page = await invokeTool(read, { path: "README.md" });
  const next: number | null = page.nextOffset;
  void next;
  const mcp = await connectMcp({ transport: { type: "http", url } });
  try {
    const tools: ToolList = [
      ...files,
      ...mcp.tools({ namespace: "test", allow: ["count"] }),
    ];
    void tools;
  } finally {
    await mcp.close();
  }
}
export async function checkTypes() {
  await manager({ limits: workerLimits() }).close();
  await delivery({ adapters: {}, authorize: () => false }).dispatch();
  const available: boolean = await limits().run({ keys: [] }, () => true);
  const database = sqlite(":memory:");
  const accounts = identity({
    pepper: new Uint8Array(32),
    store: database.table<IdentityState>("accounts"),
  });
  const scope = accounts.single!.id;
  const shared = workspace({
    catalog: () => ({ models: [{ id: "test", name: "Test" }], tools: [] }),
  });
  const links = accountLinks(accounts, "discord", () => true);
  const profile = {
    workspace: shared,
    userId: scope,
    authorize: (id: string) => accounts.allowed(id, "cli.use"),
  };
  const management = managementCommands({
    links,
    profile: () => profile,
    instructions: () => shared.personal(scope),
  });
  const linkedWeb: import("@hagent/interface-web").WebOptions["discord"] = {
    links,
    open: async () => shared.personal(scope),
  };
  void linkedWeb;
  void management;
  links.close();
  const webAuth: import("@hagent/interface-web").WebAuth = {
    ...accounts,
    canUse: (id) => accounts.allowed(id, "web.use"),
  };
  void webAuth;
  webAdmin(accounts, {
    canUse: (id) => accounts.allowed(id, "web.use"),
    ledger: accounting(),
  });
  const notes = instructions(scope, database.table<Instruction>("notes"));
  compose({ personal: notes.list() });
  scopes([{ id: scope }]).ancestors(scope);
  const graph = scopes([{ id: scope }]);
  const personal = memory({
    scope,
    ownerId: scope,
    access: (q) => graph.allows(q, () => accounts.allowed(scope, q.operation)),
  });
  personal.list();
  const members = accounts.memberIds(["staff"]);
  const accountLedger = accounting();
  accountLedger.begin(
    "example",
    userLimits({ userId: scope, allowance: accounts.allowance }),
  );
  accountLedger.totalsForUsers(members);
  createMetrics({ groups: [{ by: ["user"] }] }).totalsForUsers("tool", members);
  database.close();
  const providers: Provider[] = [
    openai,
    openaiResponses,
    openrouter,
    gemini,
  ].map((create) => create({ apiKey: "test" }));
  const tools: ToolList = [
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
    workspace: {
      store: db.table<import("@hagent/interface-web").Workspace>("workspace"),
      catalog: () => ({ models: [{ id: "test", name: "Test" }], tools: [] }),
    },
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

import { scheduler, type Job } from "@hagent/scheduler";
import { turn, scheduleTools } from "@hagent/turns";
import {
  managementCommands,
  createDiscordInterface,
} from "@hagent/interface-discord";
import { session } from "@hagent/interface-cli";
export function phaseThree(agent: Parameters<typeof session>[0]["agent"]) {
  const db = sqlite(":memory:");
  const clock = scheduler({ store: db.table<Job>("jobs") });
  const tools = scheduleTools(clock, ["list"], () => true);
  const state = turn("hello", { maxResumes: 1 });
  return { state, tools, session: session({ agent }), createDiscordInterface };
}

import { defineTool, tryInvokeTool, invokeTool } from "@hagent/core";
import { createBudget, type BudgetState } from "@hagent/accounting";
interface WeatherInput {
  city: string;
}
export async function typedTools(store: ReturnType<typeof sqlite>) {
  const weather = defineTool<WeatherInput, { temperature: number }>({
    name: "weather",
    description: "forecast",
    parameters: { type: "object" },
    execute({ city }) {
      return { temperature: city.length };
    },
    toModel(value) {
      return String(value.temperature);
    },
  });
  const result = await tryInvokeTool(weather, { city: "Yokohama" });
  if (result.ok) result.value.temperature.toFixed();
  // @ts-expect-error Missing required city.
  await invokeTool(weather, {});
  createBudget([{ key: "api", mode: "reserve", unit: "calls", limit: 5 }], {
    store: store.table<BudgetState>("budgets"),
  });
  return run("test", {
    control: toolControl({ namespace: "demo" }).control,
    tools: [weather],
    model: "test",
    provider: openai({ apiKey: "test" }),
    toolErrors: "return",
  });
}

import { createFallback } from "@hagent/fallback";
import { createCache, type CacheEntry } from "@hagent/cache";
export async function cachedLookup(db: ReturnType<typeof sqlite>) {
  const service = createFallback<string, number>([
    { id: "local", run: (query) => query.length },
  ]);
  const cache = createCache<number>({
    ttlMs: 5000,
    store: db.table<CacheEntry<number>>("lookups"),
  });
  const length = await cache.load({ scope: "test", key: "abc" }, () =>
    service.run("abc"),
  );
  return length.toFixed();
}
import {
  webSearch,
  tavily,
  exa,
  brave,
  type SearchInput,
  type SearchResult,
} from "@hagent/tool-web-search";
import { weather, weatherApi } from "@hagent/tool-weather";
import { webFetch } from "@hagent/tool-web-fetch";
export function publicTools(key: string): ToolList {
  const options = { apiKey: key };
  const search = createFallback<SearchInput, SearchResult>([
    tavily(options),
    exa(options),
    brave(options),
  ]);
  return [
    webSearch(search),
    weather(weatherApi(options)),
    webFetch({ allow: () => false }),
  ];
}

import {
  programs,
  quickJS,
  programTool,
  programManagementTools,
  sandboxTool,
  type State,
} from "@hagent/sandbox";
export function sandboxTools(db: ReturnType<typeof sqlite>) {
  const runtime = quickJS("/run/example.sock");
  const host = programs(runtime, {
    catalog: db.table<string>("programs"),
    state: db.table<State>("program-state"),
  });
  return [
    sandboxTool(runtime),
    programTool(host, () => ({
      tools: publicTools("synthetic"),
      agent: { generate: ({ prompt }) => prompt },
    })),
    ...programManagementTools(host, ["create"], () => false),
  ];
}

import { toolCommand } from "@hagent/interface-discord";
export function weatherCommand() {
  const forecast = weather(weatherApi({ apiKey: "test" }));
  const args = () => ({ location: "Yokohama" });
  // @ts-expect-error A structured value needs an explicit Discord formatter.
  toolCommand(forecast, args, () => ({}));
  return toolCommand(
    forecast,
    args,
    () => ({}),
    (day) => day.temperature.toFixed(1),
  );
}

import { chat } from "@hagent/provider-http";
export async function directOperations() {
  const [save, search, remove] = memoryTools(memory({ scope: "example" }), [
    "save",
    "search",
    "delete",
  ]);
  const entry: MemoryEntry = await invokeTool(save, { text: "demo" });
  const found: MemoryEntry[] = await invokeTool(search, { query: "demo" });
  const removed: boolean = await invokeTool(remove, { id: entry.id });
  const [list, create] = scheduleTools(
    scheduler(),
    ["list", "create"],
    () => true,
  );
  const jobs: Job[] = await invokeTool(list, {});
  const id: string = await invokeTool(create, {
    schedule: { type: "test", after: 100 },
  });
  const out = await invokeTool(shell(), { command: "echo hello" });
  const text: string = out.stdout;
  // @ts-expect-error An ID cannot be used as a memory search.
  await invokeTool(search, { id: "x" });
  // @ts-expect-error The shell requires a string command.
  await invokeTool(shell(), { command: 123 });
  const provider = chat({ apiKey: "example" }, "https://example.org", {
    streamUsage: false,
  });
  return { found, removed, jobs, id, text, provider };
}

import type { OpenRouterOptions } from "@hagent/provider-openrouter";
export function configuredProviders() {
  const options: OpenRouterOptions = {
    apiKey: "demo",
    temperature: 0,
    maxOutputTokens: 128,
    provider: { zdr: true, allow_fallbacks: false, ignore: ["demo"] },
    parameters: { reasoning: { effort: "low" } },
    headers: { "X-Title": "Example" },
  };
  // @ts-expect-error The routing policy takes a boolean.
  openrouter({ apiKey: "demo", provider: { zdr: "true" } });
  return [
    openrouter(options),
    moderateText(openrouter(options), {
      classify: openaiModeration({ apiKey: "moderation-demo" }),
      decide: result => result.flagged ? "review" : "allow",
    }),
    gemini({ apiKey: "demo", parameters: { generationConfig: { topP: 0.7 } } }),
    openaiResponses({
      apiKey: "demo",
      endpoint: "https://gateway.example/responses",
    }),
    openai({ apiKey: "demo", parameters: { reasoning_effort: "low" } }),
  ];
}

import { createMetrics, type MetricRow } from "@hagent/metrics";
import { compactAccounting, type CompactRow } from "@hagent/accounting";
export function measure(db: ReturnType<typeof sqlite>, provider: Provider) {
  const stats = createMetrics({ store: db.table<MetricRow>("metrics") });
  const ledger = compactAccounting(db.table<CompactRow>("charges"));
  const onMeasure = stats.observe();
  return run("test", {
    model: "demo",
    provider: ledger.wrap(provider, { limits: [], onMeasure }),
    onMeasure,
  });
}

import { config } from "@hagent/config";
import { modelRegistry } from "@hagent/model-registry";
const settings = config({
  schema: { version: 1, fields: {} },
  history: 1,
  authorize: () => true,
});
const models = modelRegistry<string>({ models: () => [], allow: () => false });
settings.resolve("user", []);
models.choices("user");

export async function batchConsumer(input: OpenAIBatchInput, signal: AbortSignal) {
  const batch = openaiBatch({ apiKey: "demo" });
  const file: File = openaiBatchFile(input);
  const inputFileId = await batch.upload(input, signal);
  const job = await batch.create(inputFileId, signal);
  const page = await batch.list({ limit: 10 }, signal);
  if (page.nextAfter) await batch.list({ after: page.nextAfter }, signal);
  const recovered = await batch.recover(inputFileId, signal);
  if (recovered.status === "found" && recovered.job.id === job.id) {
    await batch.retrieve(recovered.job.id, signal);
  }
  const items = new Map<string, string>();
  for await (const row of batch.results(job.id, signal)) {
    items.set(row.customId, row.ok ? row.text : row.code);
  }
  return { file, items };
}
