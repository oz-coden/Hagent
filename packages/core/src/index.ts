export * from "./measure.js";
import type { Observer } from "./measure.js";
import { Ajv } from "ajv";
import formats from "ajv-formats";

import {
  perform,
  isToolError,
  render,
  ToolError,
  failure,
  type Tool,
  type ToolResult,
} from "./tools.js";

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
export {
  defineTool,
  isToolError,
  ToolError,
  type Tool,
  type ToolResult,
  type ToolFailure,
} from "./tools.js";
// Heterogeneous tool lists lose static argument types at the schema boundary.
type RegisteredTool = Tool<any, any>;
export type ToolList = readonly RegisteredTool[];
export interface Reply {
  text: string;
  calls?: ToolCall[];
  /** Provider-owned round-trip data, e.g. signed parts. */
  metadata?: Fields;
}
export interface ImageInput {
  id: string;
  name: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  data: string;
}
export type ImageInfo = Omit<ImageInput, "data"> & { size: number };
export function describeImage(image: ImageInput): ImageInfo {
  const { id, name, mimeType, data } = image;
  if (
    !id ||
    !name ||
    !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
      mimeType,
    ) ||
    typeof data !== "string" ||
    !data ||
    Buffer.from(data, "base64").toString("base64") !== data
  )
    throw Error("Invalid image");
  return { id, name, mimeType, size: Buffer.byteLength(data, "base64") };
}
export function imageInput(
  name: string,
  mimeType: string,
  bytes: Uint8Array,
): ImageInput {
  const image = {
    id: crypto.randomUUID(),
    name,
    mimeType: mimeType as ImageInput["mimeType"],
    data: Buffer.from(bytes).toString("base64"),
  };
  describeImage(image);
  return image;
}
export type Message =
  | {
      role: "user";
      text: string;
      images?: readonly ImageInput[];
      additional?: boolean;
    }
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
export type Status =
  "waiting" | "completed" | "cancelled" | "limited" | "failed";
export type RunEvent =
  | { type: "request"; turn: number }
  | { type: "text"; delta: string }
  | { type: "usage"; turn: number; usage: Usage }
  | { type: "tool-start"; call: ToolCall }
  | { type: "tool-end"; call: ToolCall; output: string; skipped?: true }
  | { type: "end"; status: Status };

export interface ToolInvocation {
  call: ToolCall;
  signal: AbortSignal;
  runId: string;
  turn: number;
  sideEffect: NonNullable<Tool["sideEffect"]>;
  concurrencyKey?: string;
  /** Recheck before sharing an earlier result. */
  authorize(): Promise<void>;
  /** One-shot execution, including a fresh permission check. */
  execute(): Promise<unknown>;
}
export type ToolControl = (request: ToolInvocation) => Promise<unknown>;

export interface Options {
  control?: ToolControl;
  onMeasure?: Observer;
  images?: readonly ImageInput[];
  /** Return false for metadata only, true for native input, or select a vision model for this run. */
  vision?(prompt: string, files: ImageInfo[]): boolean | string;
  takeInstructions?(): string[];
  pauseAfterTools?(): boolean;
  provider: Provider;
  model: string;
  system?: string;
  history?: readonly Message[];
  tools?: ToolList;
  toolErrors?: "stop" | "return";
  maxTurns?: number;
  maxCalls?: number;
  signal?: AbortSignal;
  authorize?(call: ToolCall, signal: AbortSignal): boolean | Promise<boolean>;
  onEvent?(event: RunEvent): void;
}
export interface Result {
  status: Status;
  /** The limit that stopped this run or its enclosing turn, when known. */
  limit?: "requests" | "calls" | "deadline" | "resume";
  text: string;
  messages: Message[];
  turns: number;
  calls: number;
  usage: Array<Usage | undefined>;
  error?: Error;
}

function registry(tools: ToolList) {
  const ajv = new Ajv({
    ownProperties: true,
    strictSchema: true,
    strictTypes: false,
    allowMatchingProperties: true,
  });
  formats.default(ajv, { keywords: false });
  const entries = new Map<
    string,
    {
      tool: RegisteredTool;
      output?: ReturnType<typeof ajv.compile>;
      validate: ReturnType<typeof ajv.compile>;
    }
  >();
  for (const tool of tools) {
    if (!tool.name.trim() || entries.has(tool.name))
      throw new Error("Invalid or duplicate tool: " + tool.name);
    if (
      tool.timeoutMs !== undefined &&
      (!Number.isInteger(tool.timeoutMs) ||
        tool.timeoutMs < 1 ||
        tool.timeoutMs > 2147483647)
    )
      throw Error("Invalid tool timeout");
    if (tool.parameters.$async || tool.outputSchema?.$async)
      throw new Error("Expected synchronous JSON Schema");
    entries.set(tool.name, {
      tool,
      validate: ajv.compile(tool.parameters),
      ...(tool.outputSchema && { output: ajv.compile(tool.outputSchema) }),
    });
  }
  return entries;
}

const skippedOutput = "Not executed. Reassess after new instructions.";

// Let a control release its reservation without treating a changed instruction
// as a denied call. Only this internal signal can bypass stop-on-error.
class Superseded extends ToolError {
  constructor() {
    super({
      code: "SUPERSEDED",
      message: skippedOutput,
      outcome: "not-executed",
    });
  }
}

async function controlled<O>(
  tool: RegisteredTool,
  call: ToolCall,
  signal: AbortSignal,
  options: Pick<Options, "authorize" | "control" | "onMeasure">,
  check: ((value: unknown) => boolean) | undefined,
  runId: string,
  turn: number,
  interrupted?: () => boolean,
): Promise<O> {
  let dispatched = false;
  const execute = () =>
    perform(
      tool,
      call.args,
      { signal, callId: call.id },
      check,
      options.onMeasure,
      () => { dispatched = true; },
    );
  if (!options.control) return execute();
  const authorize = async () => {
    signal.throwIfAborted();
    if (
      options.authorize &&
      (await options.authorize(structuredClone(call), signal)) !== true
    )
      throw new ToolError({
        code: "DENIED",
        message: "Tool denied: " + call.name,
        outcome: "not-executed",
      });
    signal.throwIfAborted();
    if (interrupted?.()) throw new Superseded();
  };
  let started = false;
  const result = await options.control({
    call: structuredClone(call),
    signal,
    runId,
    turn,
    authorize,
    sideEffect: tool.sideEffect ?? "unknown",
    ...(tool.concurrencyKey !== undefined && {
      concurrencyKey: tool.concurrencyKey,
    }),
    async execute() {
      if (started) throw Error("Tool already invoked");
      started = true;
      try {
        await authorize();
        return await execute();
      } catch (error) {
        // A reservation can exist before permission is rechecked or the Tool starts.
        if (dispatched || (isToolError(error) && error.failure.outcome === "not-executed"))
          throw error;
        throw new ToolError({
          code: "PRE_DISPATCH_FAILED",
          message: "Tool could not start",
          outcome: "not-executed",
        });
      }
    },
  });
  signal.throwIfAborted();
  if (!started && check && !check(result))
    throw new ToolError({
      code: "INVALID_OUTPUT",
      message: "Invalid tool output",
      outcome: "unknown",
    });
  return result as O;
}

export type InvokeToolOptions = Pick<
  Options, "authorize" | "signal" | "onMeasure" | "control"
>;

/** Run a host-selected Tool without a model request. */
export async function invokeTool<I extends object, O>(
  tool: Tool<I, O>,
  args: NoInfer<I>,
  options: InvokeToolOptions = {},
) {
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const call = {
    name: tool.name,
    id: crypto.randomUUID(),
    args: structuredClone(args) as Fields,
  };
  const entry = registry([tool]).get(call.name)!;
  if (
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    !entry.validate(call.args)
  )
    throw new ToolError({
      code: "INVALID_ARGUMENTS",
      message: "Invalid arguments: " + call.name,
      outcome: "not-executed",
    });
  if (
    options.authorize &&
    (await options.authorize(structuredClone(call), signal)) !== true
  )
    throw new ToolError({
      code: "DENIED",
      message: "Tool denied: " + call.name,
      outcome: "not-executed",
    });
  signal.throwIfAborted();
  try {
    return await controlled<O>(tool, call, signal, options, entry.output, call.id, 1);
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
}

export async function tryInvokeTool<I extends object, O>(
  tool: Tool<I, O>,
  args: NoInfer<I>,
  options: InvokeToolOptions = {},
): Promise<ToolResult<O>> {
  try {
    return { ok: true, value: await invokeTool(tool, args, options) };
  } catch (error) {
    options.signal?.throwIfAborted();
    return failure(error);
  }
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
    let selected = model;
    if (options.images?.length) {
      const files = options.images.map(describeImage);
      const choice = options.vision?.(prompt, files) ?? true;
      if (typeof choice === "string") {
        if (!choice.trim()) throw Error("No vision model");
        selected = choice;
      }
      messages[messages.length - 1] = choice
        ? { role: "user", text: prompt, images: options.images }
        : {
            role: "user",
            text:
              prompt +
              "\nAttachments (metadata only): " +
              JSON.stringify(files),
          };
    }
    const pending: string[] = [];
    function changed() {
      pending.push(...(options.takeInstructions?.() ?? []));
      return pending.length > 0;
    }
    function append() {
      for (const text of pending.splice(0))
        messages.push({ role: "user", text, additional: true });
    }
    const runId = options.control ? crypto.randomUUID() : "";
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
        model: selected,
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
        if (changed()) {
          append();
          continue;
        }
        return finish("completed", reply.text);
      }
      if (calls + batch.length > maxCalls)
        return { ...finish("limited"), limit: "calls" };
      const ids = new Set<string>();
      const plan = batch.map((call) => {
        if (typeof call.id !== "string" || !call.id.trim() || ids.has(call.id))
          throw new Error("Invalid tool call ID");
        ids.add(call.id);
        const entry = available.get(call.name);
        let problem: ToolError | undefined;
        if (!entry)
          problem = new ToolError({
            code: "UNKNOWN_TOOL",
            message: "Unknown tool: " + call.name,
            outcome: "not-executed",
          });
        else if (
          !call.args ||
          typeof call.args !== "object" ||
          Array.isArray(call.args) ||
          !entry.validate(call.args)
        )
          problem = new ToolError({
            code: "INVALID_ARGUMENTS",
            message: "Invalid arguments: " + call.name,
            outcome: "not-executed",
          });
        if (problem && options.toolErrors !== "return") throw problem;
        return { call, entry, problem };
      });
      const results: Message[] = [];
      for (const item of plan) {
        const { call, entry } = item;
        let problem = item.problem;
        const skip = () =>
          results.push({
            role: "tool",
            name: call.name,
            id: call.id,
            text: skippedOutput,
          });
        if (changed() || options.pauseAfterTools?.()) {
          skip();
          continue;
        }
        signal.throwIfAborted();
        if (
          !problem &&
          options.authorize &&
          (await options.authorize(structuredClone(call), signal)) !== true
        ) {
          problem = new ToolError({
            code: "DENIED",
            message: "Tool denied: " + call.name,
            outcome: "not-executed",
          });
          if (options.toolErrors !== "return") throw problem;
        }
        signal.throwIfAborted();
        if (changed()) {
          skip();
          continue;
        }
        emit({ type: "tool-start", call: structuredClone(call) });
        signal.throwIfAborted();
        calls++;
        let output: string;
        try {
          if (problem) throw problem;
          const { tool, output: check } = entry!;
          const value = await controlled(
            tool,
            structuredClone(call),
            signal,
            options,
            check,
            runId,
            usage.length,
            () => changed() || !!options.pauseAfterTools?.(),
          );
          output = render(tool, value);
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof Superseded) {
            calls--;
            skip();
            emit({
              type: "tool-end",
              call: structuredClone(call),
              output: skippedOutput,
              skipped: true,
            });
            continue;
          }
          if (options.toolErrors !== "return") throw error;
          output = JSON.stringify(failure(error));
        }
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
      if (changed()) append();
      else if (options.pauseAfterTools?.()) return finish("waiting");
    }
    return { ...finish("limited"), limit: "requests" };
  } catch (error) {
    if (signal.aborted) return finish("cancelled");
    return finish(
      "failed",
      "",
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}
