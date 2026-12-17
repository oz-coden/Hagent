import { defineTool, invokeTool, type InvokeToolOptions, type ToolList } from "@hagent/core";
import {
  bounded,
  json,
  output,
  reject,
  source,
  type Runtime,
  type Limits,
  type Json,
} from "./runtime.js";

export type Program =
  { code: string; id?: never } | { id: string; code?: never };
export interface ProgramStore {
  get(id: string): string | undefined;
  set(id: string, code: string): unknown;
  delete(id: string): unknown;
}
export type State = Record<string, Json>;
export interface StateStore {
  get(key: string): State | undefined;
  set(key: string, data: State): unknown;
}
export interface AgentInput {
  prompt: string;
  data?: Json;
}
type Ask = (input: AgentInput, signal: AbortSignal) => Promise<string> | string;
export interface Access {
  method: string;
  args: Json[];
}
/** Stage immutable content before committing a stable delivery envelope. */
export function programDelivery<T extends { id: string; contentId: string }>(
  queue: { enqueue(envelope: T): boolean },
  envelope: T,
  put: (contentId: string, text: string, signal: AbortSignal) => unknown,
) {
  const record = structuredClone(envelope);
  if (!record.id.trim() || !record.contentId.trim())
    throw Error("Expected stable delivery and content IDs");
  return async (text: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    await put(record.contentId, text, signal);
    return () => queue.enqueue(record);
  };
}
export interface ProgramOptions extends Limits, Pick<InvokeToolOptions, "control" | "onMeasure"> {
  /** Unicode code points per notification, subject to the JSON transport limit. */
  maxNotificationCharacters?: number;
  delivery?: ReturnType<typeof programDelivery>;
  input?: Json;
  stateKey?: string;
  tools?: ToolList;
  agent?: { run?: Ask; generate?: Ask };
  notify?: (message: string, signal: AbortSignal) => unknown;
  authorize?: (
    request: Access,
    signal: AbortSignal,
  ) => boolean | Promise<boolean>;
  maxCalls?: number;
}
function name(key: unknown): string {
  if (
    typeof key !== "string" ||
    !key.trim() ||
    key.length > 128 ||
    ["__proto__", "constructor", "prototype"].includes(key)
  )
    reject("INVALID_KEY", "Invalid key");
  return key;
}
function validateState(state: State) {
  if (
    !state ||
    typeof state !== "object" ||
    Array.isArray(state) ||
    Object.keys(state).length > 32
  )
    reject("STATE_LIMIT", "Invalid state or too many keys");
  for (const key of Object.keys(state)) name(key);
  json(state, 16384);
}
export function programs(
  runtime: Runtime,
  stores: { catalog?: ProgramStore; state?: StateStore } = {},
) {
  const catalog = stores.catalog ?? new Map<string, string>();
  const state = stores.state ?? new Map<string, State>();
  const busy = new Set<string>();
  function register(id: string, code: string) {
    catalog.set(name(id), source(code));
  }
  function remove(id: string) {
    catalog.delete(name(id));
  }
  function resolve(program: Program) {
    if (program.id !== undefined) {
      if (program.code !== undefined)
        reject("INVALID_SOURCE", "Choose code or ID");
      const code = catalog.get(name(program.id));
      if (code === undefined) reject("NOT_FOUND", "Unknown Program");
      return source(code);
    }
    return source(program.code);
  }
  async function run(program: Program, options: ProgramOptions = {}) {
    if (options.delivery && options.notify)
      throw Error("Use either delivery or notify");
    const code = resolve(program);
    const key =
      options.stateKey === undefined ? undefined : name(options.stateKey);
    const maxNotification = options.maxNotificationCharacters ?? 1900;
    if (!Number.isSafeInteger(maxNotification) || maxNotification < 0)
      throw RangeError("Invalid notification character limit");
    const max = options.maxCalls ?? 24;
    if (!Number.isSafeInteger(max) || max < 0)
      throw RangeError("Invalid Program call limit");
    const tools = new Map(
      (options.tools ?? []).map((tool) => [tool.name, tool]),
    );
    if (options.tools && tools.size !== options.tools.length)
      throw Error("Duplicate Program tool");
    if (key && busy.has(key)) reject("BUSY", "State is in use");
    if (key) busy.add(key);
    try {
      return await bounded(options, 175000, async (signal) => {
        const staging = key ? structuredClone(state.get(key) ?? {}) : {};
        validateState(staging);
        let changed = false,
          asked = false,
          count = 0,
          active = false,
          failed = false,
          closed = false;
        let notification: string | undefined;
        async function allowed(method: string, args: Json[]) {
          signal.throwIfAborted();
          const ok = !options.authorize || (await options.authorize(
            { method, args: structuredClone(args) }, signal,
          )) === true;
          signal.throwIfAborted();
          return ok;
        }
        async function permit(method: string, args: Json[]) {
          if (!(await allowed(method, args)))
            reject("DENIED", "Program access denied");
        }
        async function dispatch(method: string, args: Json[]): Promise<Json> {
          const [first, second] = args;
          if (method === "actions.call") {
            const tool = tools.get(name(first));
            if (
              !tool ||
              args.length !== 2 ||
              !second ||
              Array.isArray(second) ||
              typeof second !== "object"
            )
              reject("DENIED", "Tool unavailable");
            return json(await invokeTool(tool, second, {
              signal,
              ...(options.control && { control: options.control }),
              ...(options.onMeasure && { onMeasure: options.onMeasure }),
              authorize: () => allowed(method, args),
            }));
          }
          if (method === "agent.run" || method === "agent.generate") {
            const ask =
              method === "agent.run"
                ? options.agent?.run
                : options.agent?.generate;
            if (
              !ask ||
              asked ||
              args.length !== 1 ||
              !first ||
              typeof first !== "object" ||
              Array.isArray(first) ||
              typeof first.prompt !== "string" ||
              !first.prompt.trim() ||
              Object.keys(first).some((k) => k !== "prompt" && k !== "data")
            )
              reject("DENIED", "Agent unavailable or invalid request");
            asked = true;
            const text = await ask(
              {
                prompt: first.prompt,
                ...(first.data !== undefined && { data: first.data }),
              },
              signal,
            );
            if (typeof text !== "string")
              reject("INVALID_RESULT", "Expected Agent text");
            return text;
          }
          if (
            method === "notify" &&
            (options.notify || options.delivery) &&
            args.length === 1 &&
            typeof first === "string" &&
            first.trim() &&
            notification === undefined
          ) {
            if (Array.from(first).length > maxNotification)
              reject("NOTIFICATION_LIMIT", "Notification exceeds character limit");
            notification = first;
            return true;
          }
          if (key && method.startsWith("state.")) {
            const id = name(first);
            if (method === "state.get" && args.length === 1)
              return Object.hasOwn(staging, id)
                ? structuredClone(staging[id]!)
                : null;
            if (
              method === "state.set" &&
              args.length === 2 &&
              second !== undefined
            ) {
              staging[id] = second;
              validateState(staging);
              changed = true;
              return true;
            }
            if (method === "state.delete" && args.length === 1) {
              changed = true;
              return delete staging[id];
            }
          }
          reject("DENIED", "Program operation unavailable");
        }
        async function call(method: string, raw: Json[]) {
          if (active || closed || failed || ++count > max) {
            failed = true;
            reject(
              "CALL_LIMIT",
              "Program requires sequential calls within the limit",
            );
          }
          active = true;
          try {
            if (
              typeof method !== "string" ||
              method.length > 128 ||
              !Array.isArray(raw)
            )
              reject("INVALID_DATA", "Invalid Program request");
            const args = json(raw, 24000) as Json[];
            if (method === "tools.call") method = "actions.call";
            // Core checks Tool access initially and again after waiting in control.
            if (method !== "actions.call") await permit(method, args);
            signal.throwIfAborted();
            const result = await dispatch(method, args);
            signal.throwIfAborted();
            return json(result, 60000);
          } catch (error) {
            failed = true;
            throw error;
          } finally {
            active = false;
          }
        }
        const result = output(
          await runtime.execute({
            code,
            signal,
            program: { input: json(options.input ?? null, 24000), call },
          }),
        );
        closed = true;
        signal.throwIfAborted();
        if (active || failed) reject("INCOMPLETE", "Incomplete Program calls");
        async function checkCommit() {
          if (key && changed) await permit("state.commit", []);
          if (notification !== undefined)
            await permit("notify", [notification]);
          signal.throwIfAborted();
        }
        await checkCommit();
        if (notification !== undefined) {
          if (options.delivery) {
            const enqueue = await options.delivery(notification, signal);
            await checkCommit();
            enqueue();
          } else {
            await options.notify!(notification, signal);
            if (key && changed) await permit("state.commit", []);
          }
        }
        signal.throwIfAborted();
        if (key && changed) state.set(key, structuredClone(staging));
        return result;
      });
    } finally {
      if (key) busy.delete(key);
    }
  }
  return { register, remove, run, get: (id: string) => catalog.get(name(id)) };
}
export function programTool(
  host: ReturnType<typeof programs>,
  allow: (
    id: string,
    input: Json,
    signal: AbortSignal,
  ) => ProgramOptions | false | Promise<ProgramOptions | false>,
) {
  return defineTool<{ id: string; input?: Json }, Json>({
    name: "run_program",
    description: "Run a host-approved registered Program.",
    cacheable: false,
    sideEffect: "unknown",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 128 },
        input: {},
      },
      additionalProperties: false,
    },
    async execute({ id, input = null }, { signal }) {
      const code = host.get(id);
      const options = await allow(id, structuredClone(input), signal);
      if (!options || code === undefined)
        reject("DENIED", "Program unavailable");
      if (host.get(id) !== code)
        reject("CONFLICT", "Program changed during authorization");
      const result = await host.run(
        { code },
        {
          ...options,
          input,
          signal: options.signal
            ? AbortSignal.any([signal, options.signal])
            : signal,
        },
      );
      return result.value;
    },
  });
}

export type Change = {
  operation: "create" | "update" | "delete";
  id: string;
  code?: string;
  previous?: string;
};
/** Register only operations the calling agent is allowed to request. */
export function programManagementTools(
  host: ReturnType<typeof programs>,
  operations: readonly Change["operation"][],
  allow: (change: Change, signal: AbortSignal) => boolean | Promise<boolean>,
) {
  return operations.map((operation) => {
    const editing = operation !== "delete";
    return defineTool<{ id: string; code?: string }, string>({
      name: "program_" + operation,
      description:
        operation +
        " a named Program in the host catalog. Does not execute it.",
      sideEffect: "non-idempotent",
      cacheable: false,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, maxLength: 128 },
          ...(editing && {
            code: { type: "string", minLength: 1, maxLength: 10000 },
          }),
        },
        required: editing ? ["id", "code"] : ["id"],
      },
      async execute({ id, code }, { signal }) {
        const previous = host.get(id);
        if ((operation === "create") !== (previous === undefined))
          reject("CONFLICT", "Program cannot be changed");
        const change: Change = {
          operation,
          id,
          ...(previous !== undefined && { previous }),
          ...(editing && { code: source(code!) }),
        };
        if ((await allow(change, signal)) !== true)
          reject("DENIED", "Program change denied");
        signal.throwIfAborted();
        if (host.get(id) !== previous)
          reject("CONFLICT", "Program changed during authorization");
        if (editing) host.register(id, code!);
        else host.remove(id);
        return id;
      },
    });
  });
}
