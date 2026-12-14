import { Ajv } from "ajv";
import formats from "ajv-formats";

export type Fields = Record<string, unknown>;
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Fields;
}
export interface ToolCall {
  id: string;
  name: string;
  args: Fields;
}
export interface ToolContext {
  signal: AbortSignal;
  callId: string;
}
export interface Tool extends ToolDefinition {
  execute(args: Fields, context: ToolContext): Promise<string> | string;
}
export interface Reply {
  text: string;
  calls?: ToolCall[];
  /** Provider-owned round-trip data, e.g. signed parts. */
  metadata?: Fields;
}
export type Message =
  | { role: "user"; text: string }
  | ({ role: "assistant" } & Reply)
  | { role: "tool"; id: string; name: string; text: string };

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  raw?: Fields;
}
export interface Request {
  model: string;
  system?: string | undefined;
  messages: readonly Message[];
  tools: readonly ToolDefinition[];
  signal: AbortSignal;
  onText(delta: string): void;
  /** Latest snapshot, not a delta. Absence means unreported. */
  onUsage(usage: Usage): void;
}
export interface Provider {
  capabilities: { streaming: boolean; tools: boolean };
  generate(request: Request): Promise<Reply>;
}
export type Status = "completed" | "cancelled" | "limited" | "failed";
export type RunEvent =
  | { type: "request"; turn: number }
  | { type: "text"; delta: string }
  | { type: "usage"; turn: number; usage: Usage }
  | { type: "tool-start"; call: ToolCall }
  | { type: "tool-end"; call: ToolCall; output: string }
  | { type: "end"; status: Status };

export interface Options {
  provider: Provider;
  model: string;
  system?: string;
  history?: readonly Message[];
  tools?: readonly Tool[];
  maxTurns?: number;
  maxCalls?: number;
  signal?: AbortSignal;
  authorize?(call: ToolCall, signal: AbortSignal): boolean | Promise<boolean>;
  onEvent?(event: RunEvent): void;
}
export interface Result {
  status: Status;
  text: string;
  messages: Message[];
  turns: number;
  calls: number;
  usage: Array<Usage | undefined>;
  error?: Error;
}

function registry(tools: readonly Tool[]) {
  const ajv = new Ajv({
    ownProperties: true,
    strictSchema: true,
    strictTypes: false,
    allowMatchingProperties: true,
  });
  formats.default(ajv, { keywords: false });
  const entries = new Map<
    string,
    { tool: Tool; validate: ReturnType<typeof ajv.compile> }
  >();
  for (const tool of tools) {
    if (!tool.name.trim() || entries.has(tool.name))
      throw new Error("Invalid or duplicate tool: " + tool.name);
    if (tool.parameters.$async)
      throw new Error("Expected synchronous JSON Schema");
    entries.set(tool.name, { tool, validate: ajv.compile(tool.parameters) });
  }
  return entries;
}

/** A fresh run. Only fully answered tool batches are committed to history. */
export async function run(prompt: string, options: Options): Promise<Result> {
  const result = await execute(prompt, options);
  options.onEvent?.({ type: "end", status: result.status });
  return result;
}

async function execute(prompt: string, options: Options): Promise<Result> {
  const {
    provider,
    model,
    system,
    tools = [],
    signal = new AbortController().signal,
    maxTurns = Infinity,
    maxCalls = Infinity,
  } = options;
  const messages: Message[] = [
    ...(options.history ?? []),
    { role: "user", text: prompt },
  ];
  const usage: Result["usage"] = [];
  let calls = 0;
  const emit = (event: RunEvent) => options.onEvent?.(event);
  const finish = (status: Status, text = "", error?: Error): Result => {
    return {
      status,
      text,
      messages,
      turns: usage.length,
      calls,
      usage,
      ...(error && { error }),
    };
  };

  try {
    signal.throwIfAborted();
    if (!prompt.trim() || !model.trim())
      throw new Error("Expected prompt and model");
    for (const n of [maxTurns, maxCalls]) {
      if (n !== Infinity && (!Number.isSafeInteger(n) || n < 0))
        throw new Error("Invalid run limit");
    }
    if (tools.length && !provider.capabilities.tools)
      throw new Error("Provider does not support tools");
    const available = registry(tools);
    const definitions = tools.map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    }));
    while (usage.length < maxTurns) {
      signal.throwIfAborted();
      const turn = usage.length + 1;
      emit({ type: "request", turn });
      signal.throwIfAborted();
      usage.push(undefined);
      let streamed = false;
      const reply = await provider.generate({
        model,
        system,
        signal,
        messages: [...messages],
        tools: definitions,
        onText(delta) {
          signal.throwIfAborted();
          if (delta) streamed = true;
          emit({ type: "text", delta });
        },
        onUsage(value) {
          usage[turn - 1] = value;
          emit({ type: "usage", turn, usage: value });
        },
      });
      signal.throwIfAborted();
      if (!streamed && reply.text) emit({ type: "text", delta: reply.text });
      signal.throwIfAborted();
      const batch = reply.calls ?? [];
      const assistant: Message = { ...reply, role: "assistant" };
      if (!batch.length) {
        if (!reply.text) throw new Error("Empty model reply");
        messages.push(assistant);
        return finish("completed", reply.text);
      }
      if (calls + batch.length > maxCalls) return finish("limited");
      const ids = new Set<string>();
      const plan = batch.map((call) => {
        if (typeof call.id !== "string" || !call.id.trim() || ids.has(call.id))
          throw new Error("Invalid tool call ID");
        ids.add(call.id);
        const entry = available.get(call.name);
        if (!entry) throw new Error("Unknown tool: " + call.name);
        if (
          !call.args ||
          typeof call.args !== "object" ||
          Array.isArray(call.args) ||
          !entry.validate(call.args)
        )
          throw new Error("Invalid arguments: " + call.name);
        return { call, tool: entry.tool };
      });
      const results: Message[] = [];
      for (const { call, tool } of plan) {
        signal.throwIfAborted();
        if (
          options.authorize &&
          (await options.authorize(structuredClone(call), signal)) !== true
        )
          throw new Error("Tool denied: " + call.name);
        signal.throwIfAborted();
        emit({ type: "tool-start", call: structuredClone(call) });
        signal.throwIfAborted();
        calls++;
        const output = await tool.execute(structuredClone(call.args), {
          signal,
          callId: call.id,
        });
        if (typeof output !== "string")
          throw new Error("Expected string tool output");
        results.push({
          role: "tool",
          name: call.name,
          id: call.id,
          text: output,
        });
        emit({ type: "tool-end", call: structuredClone(call), output });
      }
      messages.push(assistant, ...results);
      signal.throwIfAborted();
    }
    return finish("limited");
  } catch (error) {
    if (signal.aborted) return finish("cancelled");
    return finish(
      "failed",
      "",
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}
