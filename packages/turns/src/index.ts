import {
  run,
  describeImage,
  type Message,
  type Options,
  type Result,
  type Tool,
  type Status,
} from "@hagent/core";
import { scheduler, type Schedule, type Job } from "@hagent/scheduler";

export interface Wake {
  at: number;
  instruction: string;
  data?: unknown;
}
export interface Limits {
  maxResumes: number;
  maxRequests?: number;
  maxCalls?: number;
  deadline?: number;
}
export interface Turn {
  id: string;
  prompt: string;
  status: Status | "running" | "interrupted";
  messages: Message[];
  resumes: number;
  requests: number;
  calls: number;
  limits: Limits;
  wake?: Wake;
  visionModel?: string;
  instructions: string[];
}
export function turn(
  prompt: string,
  limits: Limits,
  history: readonly Message[] = [],
  id: string = crypto.randomUUID(),
): Turn {
  for (const limit of Object.values(limits))
    if (!Number.isSafeInteger(limit) || limit < 0)
      throw Error("Invalid turn limit");
  return {
    id,
    prompt,
    limits: { ...limits },
    messages: structuredClone([...history]),
    status: "running",
    requests: 0,
    resumes: 0,
    calls: 0,
    instructions: [],
  };
}
export function expired(t: Turn, now = Date.now()) {
  return now >= (t.limits.deadline ?? Infinity);
}
/** Copy only committed history for another turn. Image bytes belong to this turn. */
export function committedHistory(t: Turn): Message[] {
  if (t.status !== "completed") throw Error("Incomplete turn");
  return structuredClone(
    t.messages.map((message) => {
      if (message.role !== "user" || !message.images) return message;
      const { images, ...rest } = message;
      return rest;
    }),
  );
}

const advancing = new WeakSet<Turn>();
/** Call once for the initial run, then only after claiming a saved wake.
 * State belongs to the host. Persist it before releasing a waiting turn. */
export async function advance(
  t: Turn,
  options: Options,
  now: () => number = Date.now,
): Promise<Result> {
  if (advancing.has(t)) throw Error("Turn already in progress");
  advancing.add(t);
  try {
    return await step(t, options, now);
  } finally {
    advancing.delete(t);
  }
}

async function step(
  t: Turn,
  options: Options,
  now: () => number,
): Promise<Result> {
  const wake = t.wake,
    manual = t.instructions.length > 0;
  if (t.status !== "running" && t.status !== "waiting")
    throw Error("Inactive turn");
  const timedOut = expired(t, now());
  if (timedOut || (wake && !manual && t.resumes >= t.limits.maxResumes)) {
    t.status = "limited";
    delete t.wake;
    return {
      status: "limited",
      limit: timedOut ? "deadline" : "resume",
      messages: t.messages,
      text: "",
      usage: [],
      turns: 0,
      calls: 0,
    };
  }
  if (wake && !manual) t.resumes++;
  delete t.wake;
  t.status = "running";
  const prompt = wake
    ? manual
      ? t.instructions.splice(0).join("\n")
      : wake.instruction
    : t.prompt;
  let planned: Wake | undefined;
  const resume: Tool = {
    name: "schedule_resume",
    description:
      "Suspend this turn and continue later. Delay is in milliseconds.",
    parameters: {
      type: "object",
      required: ["after", "instruction"],
      properties: {
        after: { type: "integer", minimum: 1 },
        instruction: { type: "string", minLength: 1 },
        data: {},
      },
      additionalProperties: false,
    },
    execute({ after, instruction, data }) {
      const at = now() + Number(after);
      if (
        !Number.isSafeInteger(at) ||
        at > 8640000000000000 ||
        expired(t, at) ||
        t.resumes >= t.limits.maxResumes
      )
        return "Resume limit or deadline reached";
      planned = {
        at,
        instruction: String(instruction),
        ...(data !== undefined && { data }),
      };
      return "Resume scheduled";
    },
  };
  const bound = (
    local: number | undefined,
    total: number | undefined,
    used: number,
  ) => Math.min(local ?? Infinity, (total ?? Infinity) - used);
  const deadline = t.limits.deadline;
  const delay =
    deadline === undefined ? Infinity : Math.max(0, deadline - now());
  const deadlineSignal =
    delay <= 2147483647 ? AbortSignal.timeout(delay) : undefined;
  // Recheck the original image selection before forwarding saved pixels.
  // Older checkpoints carry images but no recorded model.
  let model = options.model;
  if (wake) {
    const original = t.messages.findLast(
      (m) => m.role === "user" && m.images?.length,
    );
    if (original?.role === "user" && original.images) {
      try {
        const choice =
          options.vision?.(original.text, original.images.map(describeImage)) ??
          true;
        const approved = typeof choice === "string" ? choice : model;
        if (
          !choice ||
          !approved.trim() ||
          (t.visionModel !== undefined && t.visionModel !== approved)
        )
          throw Error("Original vision model is no longer available");
        model = t.visionModel = approved;
      } catch (error) {
        t.status = "failed";
        return {
          status: "failed",
          messages: t.messages,
          text: "",
          usage: [],
          turns: 0,
          calls: 0,
          error: error instanceof Error ? error : Error(String(error)),
        };
      }
    }
  }
  const result = await run(prompt, {
    ...options,
    model,
    vision(prompt, files) {
      const choice = options.vision?.(prompt, files) ?? true;
      if (choice) t.visionModel = typeof choice === "string" ? choice : model;
      return choice;
    },
    history: t.messages,
    ...(deadlineSignal && {
      signal: options.signal
        ? AbortSignal.any([options.signal, deadlineSignal])
        : deadlineSignal,
    }),
    tools: [
      ...(options.tools ?? []),
      ...(t.resumes < t.limits.maxResumes ? [resume] : []),
    ],
    maxTurns: bound(options.maxTurns, t.limits.maxRequests, t.requests),
    maxCalls: bound(options.maxCalls, t.limits.maxCalls, t.calls),
    takeInstructions() {
      const items = [
        ...t.instructions.splice(0),
        ...(options.takeInstructions?.() ?? []),
      ];
      if (items.length) planned = undefined;
      return items;
    },
    pauseAfterTools: () => !!planned,
  });
  const continued = result.messages[t.messages.length];
  if (wake && continued?.role === "user") continued.additional = true;
  if (deadlineSignal?.aborted && !options.signal?.aborted) {
    result.status = "limited";
    result.limit = "deadline";
  }
  t.requests += result.turns;
  t.calls += result.calls;
  t.status = result.status;
  if (result.status === "waiting" && planned) t.wake = planned;
  if (result.status === "waiting" || result.status === "completed")
    t.messages = result.messages;
  return result;
}

type Clock = ReturnType<typeof scheduler>;
interface ScheduleToolMap {
  list: Tool<Record<string, never>, Job[]>;
  get: Tool<{ id: string }, Job>;
  create: Tool<{ schedule: Schedule }, string>;
  update: Tool<{ id: string; schedule: Schedule }, "updated">;
  cancel: Tool<{ id: string }, boolean>;
  pause: Tool<{ id: string }, boolean>;
  resume: Tool<{ id: string }, boolean>;
  history: Tool<{ id: string }, Job["history"]>;
  run: Tool<{ id: string }, "started">;
}
export type ScheduleOperation = keyof ScheduleToolMap;
type Allow = (
  operation: ScheduleOperation,
  current?: Job,
  spec?: Schedule,
) => boolean;

/** Expose only the operations granted by the host. Always check the current target. */
export function scheduleTools<const Ops extends readonly ScheduleOperation[]>(
  clock: Clock,
  operations: Ops,
  allow: Allow,
): { [K in keyof Ops]: ScheduleToolMap[Ops[K]] };
export function scheduleTools(
  clock: Clock,
  operations: readonly ScheduleOperation[],
  allow: Allow,
): Tool<Record<string, unknown>, unknown>[] {
  return operations.map((op) => {
    const id = op !== "list" && op !== "create",
      spec = op === "create" || op === "update";
    const properties = {
      ...(id && { id: { type: "string" } }),
      ...(spec && {
        schedule: {
          type: "object",
          required: ["type"],
          properties: {
            type: { type: "string" },
            data: {},
            after: { type: "integer", minimum: 0 },
            at: { type: "integer" },
            every: { type: "integer", minimum: 1 },
            cron: { type: "string" },
            timezone: { type: "string" },
            startAt: { type: "integer" },
            endAt: { type: "integer" },
            count: { type: "integer", minimum: 1 },
            overlap: { enum: ["skip", "parallel", "queue", "coalesce"] },
            missed: { enum: ["latest", "all", "skip"] },
            gracePeriod: { type: "integer", minimum: 0 },
          },
          additionalProperties: false,
        },
      }),
    };
    return {
      name: op === "resume" ? "schedule_unpause" : "schedule_" + op,
      description: "Scheduler: " + op + " (timestamps and intervals in ms)",
      parameters: {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
      execute(args) {
        const key = String(args.id),
          input = args.schedule as Schedule | undefined;
        if (op === "list") return clock.list((j) => allow(op, j) === true);
        const current = id ? clock.get(key) : undefined;
        if (allow(op, current, input) !== true) throw Error("Denied");
        if (op === "create") return clock.schedule(input!);
        if (op === "update") {
          clock.update(key, input!);
          return "updated";
        }
        if (op === "run") {
          clock.runNow(key);
          return "started";
        }
        return clock[op](key);
      },
    };
  });
}
export * from "./context.js";
