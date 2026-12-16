import {
  resolveProfile,
  type Profile,
  type ResolvedSettings,
} from "@hagent/instructions";
import { run, type Options, type Result } from "@hagent/core";

export interface Terminal {
  output?(text: string): void;
  progress?(text: string): void;
}

// Do not let model output issue terminal control sequences.
function plain(text: string) {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** One CLI invocation. The host owns argument parsing and exit codes. */
export async function cli(
  prompt: string,
  options: Options & {
    profile?: Profile;
    temporary?: boolean;
    temporaryTools?: readonly string[];
  },
  terminal: Terminal = {},
): Promise<Result> {
  const {
    output = (text) => process.stdout.write(text),
    progress = (text) => process.stderr.write(text),
  } = terminal;
  const interrupt = new AbortController();
  const cancel = () => interrupt.abort();
  const signal = options.signal
    ? AbortSignal.any([interrupt.signal, options.signal])
    : interrupt.signal;
  let newline = false;
  process.on("SIGINT", cancel);
  try {
    const resolved =
      options.profile && resolveProfile(options.profile, !!options.temporary);
    const result = await run(prompt, {
      ...options,
      ...(resolved && {
        model: resolved.model,
        system: [options.system, resolved.text].filter(Boolean).join("\n\n"),
        tools: (options.tools ?? []).filter((t) =>
          resolved.tools.includes(t.name),
        ),
      }),
      ...(options.temporary && {
        history: [],
        tools: (options.tools ?? []).filter(
          (t) =>
            options.temporaryTools?.includes(t.name) &&
            (!resolved || resolved.tools.includes(t.name)),
        ),
      }),
      signal,
      onEvent(event) {
        options.onEvent?.(event);
        if (event.type === "text") {
          output(plain(event.delta));
          newline = !event.delta.endsWith("\n");
        }
        if (event.type === "tool-start") {
          if (newline) {
            output("\n");
            newline = false;
          }
          progress("[tool] " + plain(event.call.name) + "\n");
        }
      },
    });
    if (newline) output("\n");
    if (result.status !== "completed")
      progress(
        plain("[" + result.status + "] " + (result.error?.message ?? "")) +
          "\n",
      );
    return result;
  } finally {
    process.off("SIGINT", cancel);
  }
}

import { scheduler } from "@hagent/scheduler";
import {
  advance,
  committedHistory,
  turn,
  type Limits,
  type Turn,
} from "@hagent/turns";
import type { Message, ImageInput } from "@hagent/core";

export interface SessionOptions {
  profile?: Omit<Profile, "once">;
  agent: (ctx: {
    temporary: boolean;
    userId?: string;
    settings?: ResolvedSettings;
    turnId: string;
    data?: unknown;
  }) => Options;
  terminal?: Terminal;
  limits?: Limits;
  temporary?: boolean;
  temporaryTools?: readonly string[];
}
export interface Session {
  submit(prompt: string, images?: ImageInput[]): Promise<Result>;
  cancel(): void;
  clear(): Promise<void>;
  close(): Promise<void>;
  readonly completed: number;
  rewind(keep: number): void;
  branch(keep?: number): Session;
  side(keep?: number): Session;
}
/** Each child owns its own history, scheduler and cancellation scope. */
export function session(settings: SessionOptions): Session {
  return openSession(settings, [], []);
}
function openSession(
  settings: SessionOptions,
  history: Message[],
  ends: number[],
): Session {
  const bound = settings.profile?.userId;
  function boundary(keep: number) {
    if (
      settings.profile?.userId !== bound ||
      closed ||
      state?.status === "running" ||
      state?.status === "waiting" ||
      !Number.isSafeInteger(keep) ||
      keep < 0 ||
      keep > ends.length
    )
      throw Error("Invalid or busy session");
    return keep === 0 ? 0 : ends[keep - 1]!;
  }
  function fork(keep: number, temporary: boolean) {
    const end = boundary(keep);
    return openSession(
      { ...settings, temporary },
      structuredClone(history.slice(0, end)),
      ends.slice(0, keep),
    );
  }
  let state: Turn | undefined,
    abort: AbortController | undefined,
    timer: string | undefined;
  let running: Promise<Result> | undefined,
    closed = false;
  const clock = scheduler({
    onError: (error) => settings.terminal?.progress?.(String(error)),
    onEvent: (e) => {
      if (e.status === "completed") clock.delete(e.taskId);
    },
  });
  clock.register("resume", async (e) => {
    if (timer !== e.taskId || closed) return;
    timer = undefined;
    await dispatch();
  });
  clock.start();
  function dispatch(images?: ImageInput[]) {
    const t = state!,
      control = (abort = new AbortController());
    // Claim a saved wake before another synchronous submit can claim it.
    t.status = "running";
    // Publish the in-flight promise before calling any host callbacks.
    running = Promise.resolve()
      .then(async () => {
        const profile = settings.profile;
        if (profile?.userId !== bound) throw Error("Profile changed");
        const resolved =
          profile && resolveProfile(profile, !!settings.temporary);
        const agent = settings.agent({
          ...(profile &&
            resolved && {
              userId: profile.userId,
              settings: structuredClone(resolved),
            }),
          temporary: !!settings.temporary,
          turnId: t.id,
          data: t.wake?.data,
        });
        const result = await advance(t, {
          ...agent,
          ...(resolved && {
            model: resolved.model,
            system: [agent.system, resolved.text].filter(Boolean).join("\n\n"),
            tools: (agent.tools ?? []).filter((t) =>
              resolved.tools.includes(t.name),
            ),
          }),
          ...(images && { images }),
          signal: agent.signal
            ? AbortSignal.any([agent.signal, control.signal])
            : control.signal,
          ...(settings.temporary && {
            tools: (agent.tools ?? []).filter(
              (tool) =>
                settings.temporaryTools?.includes(tool.name) &&
                (!resolved || resolved.tools.includes(tool.name)),
            ),
          }),
          onEvent(event) {
            agent.onEvent?.(event);
            if (event.type === "text")
              settings.terminal?.output?.(plain(event.delta));
          },
        });
        if (result.status === "completed") {
          history = committedHistory(t);
          ends.push(history.length);
        }
        if (!closed && result.status === "waiting")
          timer = clock.schedule({ type: "resume", at: t.wake!.at });
        return result;
      })
      .catch((error) => {
        t.status = "failed";
        delete t.wake;
        if (state === t) running = undefined;
        throw error;
      });
    return running;
  }
  function cancel() {
    if (timer) {
      clock.cancel(timer);
      clock.delete(timer);
      timer = undefined;
    }
    if (state?.status === "waiting") {
      state.status = "cancelled";
      delete state.wake;
    }
    abort?.abort();
  }
  return {
    submit(prompt: string, images?: ImageInput[]) {
      if (closed || !prompt.trim())
        throw Error("Inactive session or empty prompt");
      if (state && (state.status === "waiting" || state.status === "running")) {
        if (images?.length) throw Error("Attach images to a new turn");
        state.instructions.push(prompt);
        if (state.status === "running") return running!;
        if (timer) {
          clock.cancel(timer);
          clock.delete(timer);
          timer = undefined;
        }
      } else
        state = turn(
          prompt,
          settings.temporary
            ? { ...settings.limits, maxResumes: 0 }
            : (settings.limits ?? { maxResumes: 0 }),
          history,
        );
      return dispatch(images);
    },
    cancel,
    get completed() {
      return ends.length;
    },
    rewind(keep) {
      history = history.slice(0, boundary(keep));
      ends.length = keep;
      state = undefined;
      running = undefined;
    },
    branch(keep = ends.length) {
      return fork(keep, !!settings.temporary);
    },
    side(keep = ends.length) {
      return fork(keep, true);
    },
    async clear() {
      cancel();
      await running;
      state = undefined;
      history = [];
      ends.length = 0;
      running = undefined;
    },
    async close() {
      closed = true;
      cancel();
      await clock.stop();
      await running;
      state = undefined;
      history = [];
      ends.length = 0;
      running = undefined;
    },
  };
}
