export type * from "./types.js";
import { randomUUID } from "node:crypto";
import type {
  Runtime,
  Resources,
  Definition,
  Request,
  Agent,
  Handle,
  Event,
  Result,
  FinalRecord,
  Message,
  Summary,
  Context,
  Identity,
} from "./types.js";
import {
  Stop,
  check,
  digest,
  fields,
  freeze,
  identity,
  nat,
  valid,
  validateMessages,
} from "./guard.js";
import { Clock, observer, settle } from "./clock.js";
import { register, configure, type Config, type Entry } from "./registry.js";
import { Actions, Locks, type Op } from "./actions.js";
import { Loop } from "./model.js";

type Options = Resources & {
  slots?: number;
  queue?: number;
  backgroundSlots?: number;
};
type Job = { lane: string; bg: boolean; clock: Clock; start: () => void };
function snapshot(request: Request) {
  fields(
    request,
    "pureOnly identity input receivedMs session intent budgetGroup task history authorizeHistory signal deadlineMs lane background choice visible ephemeral waitUntilMs onEvent onText",
  );
  const { signal, onEvent, onText, authorizeHistory, ...data } = request;
  for (const x of [data.pureOnly, data.ephemeral, data.background])
    check(x === undefined || typeof x === "boolean");
  for (const f of [onEvent, onText, authorizeHistory])
    check(f === undefined || typeof f === "function");
  for (const n of [data.receivedMs, data.deadlineMs, data.waitUntilMs])
    check(n === undefined || nat(n));
  for (const k of [
    data.lane,
    data.session,
    data.intent,
    data.task,
    data.budgetGroup,
  ])
    check(k === undefined || valid(k));
  if (data.identity !== undefined) identity(data.identity);
  else check(!data.history && !data.task && !data.budgetGroup);
  if (data.visible !== undefined)
    check(Array.isArray(data.visible) && data.visible.every(valid));
  if (data.choice !== undefined) {
    if (typeof data.choice === "string")
      check(["required", "auto", "none"].includes(data.choice));
    else {
      fields(data.choice, "name");
      check(valid(data.choice.name));
    }
  }
  if (data.ephemeral) delete data.history;
  check(data.history === undefined || Array.isArray(data.history));
  check(signal === undefined || signal instanceof AbortSignal);
  const r: Request = Object.freeze({
    ...freeze(structuredClone(data)),
    ...(signal && { signal }),
    ...(authorizeHistory && data.history?.length && { authorizeHistory }),
    ...(onEvent && { onEvent }),
    ...(onText && { onText }),
  });
  const content =
    typeof r.input === "string"
      ? [{ kind: "text" as const, text: r.input }]
      : r.input;
  check(
    Array.isArray(content) &&
      content.length &&
      content.some(
        (b) => b.kind === "image" || b.kind === "file" || valid(b.text),
      ),
  );
  const messages: Message[] = [...(r.history ?? []), { role: "user", content }];
  validateMessages(messages);
  return { r, messages };
}
const anonymous = Object.freeze({
  scope: "local",
  principal: "anonymous",
  audience: "self",
});
export function createRuntime(options: Options = {}): Runtime {
  fields(
    options,
    "slots queue backgroundSlots journal admission records external accounting",
  );
  const {
    slots = 4,
    queue = 80,
    backgroundSlots = Math.min(slots - 1, 3),
    ...resources
  } = options;
  check(
    nat(slots) &&
      slots >= 1 &&
      nat(queue) &&
      nat(backgroundSlots) &&
      backgroundSlots < slots,
  );
  const locks = new Locks(),
    cooling = new Map<string, number>();
  const active = new Set<Handle>(),
    lanes = new Set<string>(),
    waiting: Job[] = [],
    intents = new Map<
      string,
      { fingerprint: string; handle: Handle; agent: Config }
    >();
  let closed = false,
    background = 0,
    isolated = 0;
  function dispatch() {
    if (closed) return;
    const seen = new Set<string>();
    for (const job of [...waiting]) {
      if (lanes.size >= slots) break;
      if (job.clock.isStopped() || seen.has(job.lane) || lanes.has(job.lane))
        continue;
      seen.add(job.lane);
      if (job.bg && background >= backgroundSlots) continue;
      waiting.splice(waiting.indexOf(job), 1);
      lanes.add(job.lane);
      if (job.bg) background++;
      job.start();
    }
  }
  function run(
    d: Config,
    entries: Map<string, Entry>,
    request: Request,
  ): Handle {
    const id = randomUUID(),
      received = performance.now(),
      now = Date.now(),
      busy = new Set<Promise<unknown>>();
    let accept!: (ok: boolean) => void;
    const admitted = new Promise<boolean>((resolve) => {
      accept = resolve;
    });
    const operations: Op[] = [],
      summary: Summary = { run: id, attempts: [], operations };
    const listeners = new Set<(e: Event) => void>();
    let seq = 0,
      finished = false,
      owned = false,
      key = "",
      job: Job | undefined,
      terminal: Result | undefined;
    let clock = new Clock(busy);
    let r: Request,
      who: Identity,
      intent: string,
      messages: Message[],
      fingerprint: string;
    let error: unknown;
    try {
      check(!closed, "closed");
      ({ r, messages } = snapshot(request));
      who = r.identity ?? anonymous;
      intent = r.intent ?? id;
      key = digest([who, intent]);
      fingerprint = digest([
        messages,
        r.session,
        r.visible,
        r.choice,
        r.budgetGroup,
        r.task,
        !!r.background,
        !!r.ephemeral,
        !!r.pureOnly,
      ]);
      const old = intents.get(key);
      if (old) {
        check(
          !resources.admission &&
            old.agent === d &&
            old.fingerprint === fingerprint,
          "conflict",
        );
        return old.handle;
      }
      clock = new Clock(
        busy,
        r.signal,
        Math.min(
          d.limits.queueMs ?? Infinity,
          (r.deadlineMs ?? Infinity) - now,
          (r.waitUntilMs ?? Infinity) - now,
        ) -
          (performance.now() - received),
      );
      if (r.onEvent) listeners.add(observer(r.onEvent));
    } catch (e) {
      error = e;
    }
    const fail = (e: unknown): Result => ({
      ...summary,
      kind: e instanceof Stop ? e.kind : "failed",
      code: e instanceof Stop ? e.code : "internal",
    });
    const publish = (e: Event) => {
      for (const fn of listeners) fn(e);
    };
    const perform = async (): Promise<Result> => {
      if (error) return fail(error);
      const meta = Object.freeze({
        ...who,
        intent,
        budgetGroup: r.budgetGroup ?? who.scope,
      });
      const { records, admission } = resources;
      const emit = async (type: Event["type"], status?: Event["status"]) => {
        clock.check();
        const event: Event = freeze({
          run: id,
          seq: ++seq,
          type,
          ...(status && { status }),
        });
        if (records) await clock.wait(() => records.append(event, meta));
        publish(event);
      };
      let recording = false;
      try {
        clock.check();
        check(!closed && isolated < slots, "closed");
        check(!r.background || backgroundSlots > 0, "background");
        if (admission)
          await clock.wait(() =>
            admission.admit(who, intent, !!r.background, fingerprint, id),
          );
        accept(true);
        recording = true;
        await emit("queued");
        clock.check();
        await new Promise<void>((resolve, reject) => {
          const stop = () => reject(clock.signal.reason);
          job = {
            lane: digest([who.scope, r.lane ?? r.session ?? id]),
            bg: !!r.background,
            clock,
            start() {
              owned = true;
              clock.signal.removeEventListener("abort", stop);
              clock.reset(
                Math.min(
                  d.limits.runMs,
                  (r.deadlineMs ?? Infinity) -
                    now -
                    (performance.now() - received),
                ),
              );
              resolve();
            },
          };
          clock.signal.addEventListener("abort", stop, { once: true });
          waiting.push(job);
          dispatch();
          if (!owned && waiting.length > queue) {
            waiting.splice(waiting.indexOf(job), 1);
            reject(new Stop("full"));
          }
        });
        clock.check();
        const c: Context = Object.freeze({
          ...meta,
          run: id,
          receivedMs: r.receivedMs ?? now,
          deadlineMs: Date.now() + Math.ceil(clock.left),
          signal: clock.signal,
          ...(r.task && { task: r.task }),
        });
        await emit("started");
        if (d.prepare && r.identity && !r.ephemeral) {
          const additions = await clock.wait(() => d.prepare!(r, c));
          const last = messages.at(-1)!;
          check(last.role === "user");
          messages[messages.length - 1] = {
            role: "user",
            content: [...last.content, ...structuredClone(additions)],
          };
        }
        const actions = new Actions(d, resources, locks, who, operations);
        const loop = new Loop(
          d,
          r,
          entries,
          resources,
          who,
          c,
          clock,
          actions,
          cooling,
          { attempt: () => emit("attempt"), tool: (s) => emit("tool", s) },
          summary,
        );
        terminal = await loop.run(messages);
        clock.check();
      } catch (e) {
        terminal = fail(clock.signal.aborted ? clock.signal.reason : e);
      }
      clock.close();
      if (recording) {
        let event: Event = { run: id, seq: ++seq, type: "settling" };
        try {
          if (records)
            await settle(clock, () => records.append(freeze(event), meta));
        } catch {
          terminal = fail(new Stop("record", "pending"));
        }
        publish(event);
        event = {
          run: id,
          seq: ++seq,
          type: "terminal",
          status: terminal.kind,
        };
        const sink = records?.terminal;
        if (sink) {
          // Preserve the candidate until the writer has resolved an uncertain
          // acknowledgement. Only the writer may choose the fallback record.
          const candidate: FinalRecord = freeze(
            "text" in terminal
              ? { run: id, kind: terminal.kind, text: terminal.text }
              : { run: id, kind: terminal.kind, code: terminal.code },
          );
          freeze(event);
          const cleanup = new Clock(busy, undefined, 5000);
          try {
            await cleanup.race(() =>
              sink.commit(event, candidate, meta, cleanup.signal),
            );
          } catch {
            cleanup.cancel();
            let committed = false;
            try {
              committed =
                sink.reconcile(event, candidate, meta) === "committed";
            } catch {
              // No authoritative receipt. Never publish the candidate on error.
            }
            if (!committed) terminal = fail(new Stop("archive", "pending"));
          } finally {
            cleanup.close();
          }
        } else if (records) {
          try {
            await settle(clock, () => records.append(freeze(event), meta));
          } catch {
            terminal = fail(new Stop("record", "pending"));
          }
        }
        publish({ ...event, status: terminal.kind });
      }
      return terminal;
    };
    const result = Promise.resolve()
      .then(perform)
      .catch(fail)
      .finally(() => {
        accept(false);
        finished = true;
        clock.close();
        listeners.clear();
        active.delete(handle);
        if (intents.get(key)?.handle === handle) intents.delete(key);
        if (job && !owned) {
          const i = waiting.indexOf(job);
          if (i !== -1) waiting.splice(i, 1);
        }
        if (job && owned) {
          const release = () => {
            lanes.delete(job!.lane);
            if (job!.bg) background--;
            dispatch();
          };
          if (busy.size) {
            isolated++;
            void Promise.allSettled([...busy]).then(() => {
              isolated--;
              release();
            });
          } else release();
        }
        dispatch();
      });
    const handle: Handle = {
      admitted,
      id,
      result,
      cancel() {
        if (!finished && !terminal) clock.cancel();
      },
      on(fn) {
        const callback = observer(fn);
        if (!finished) listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };
    if (!error) {
      active.add(handle);
      intents.set(key, { fingerprint: fingerprint!, handle, agent: d });
    }
    return Object.freeze(handle);
  }
  return {
    agent(definition) {
      check(!closed, "closed");
      const d = configure(definition),
        { entries, issues } = register(d, resources);
      return { issues, run: (request) => run(d, entries, request) };
    },
    async close() {
      closed = true;
      for (const h of active) h.cancel();
      await Promise.all([...active].map((h) => h.result));
    },
  };
}
export function createAgent(
  d: Definition & Resources,
): Agent & { close(): Promise<void> } {
  const { journal, admission, accounting, external, records, ...definition } =
    d;
  const runtime = createRuntime({
    ...(journal && { journal }),
    ...(admission && { admission }),
    ...(accounting && { accounting }),
    ...(external && { external }),
    ...(records && { records }),
  });
  return { ...runtime.agent(definition), close: runtime.close };
}
