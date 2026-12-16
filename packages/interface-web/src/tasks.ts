import { bindMemory, type RequestMemory } from "@hagent/memory";
import {
  workspace,
  type WorkspaceOptions,
  type ChatSettings,
  type Settings,
  type ResolvedSettings,
} from "@hagent/instructions";
import { scheduler } from "@hagent/scheduler";
import {
  advance,
  committedHistory,
  turn,
  type Limits,
  type Turn as LogicalTurn,
} from "@hagent/turns";
import {
  type ImageInput,
  type Message,
  type Options,
  type Status,
} from "@hagent/core";

interface Artifact {
  id: string;
  name: string;
  data: string;
}
interface Turn {
  text: string;
  tools: { name: string; output?: string }[];
}
interface Task {
  excluded?: boolean;
  once?: Settings;
  checkpoint?: LogicalTurn;
  images?: ImageInput[];
  additions?: string[];
  id: string;
  prompt: string;
  createdAt: number;
  status: Status | "queued" | "running" | "cancelling" | "interrupted";
  turns: Turn[];
  artifacts: Artifact[];
}
export interface Conversation {
  source?: { id: string; kind: "branch" | "side"; taskId: string };
  chat?: ChatSettings;
  userId?: string;
  temporary?: boolean;
  format: 1;
  id: string;
  history: Message[];
  tasks: Task[];
}

export interface WebStore {
  delete?(id: string): boolean;
  values(): Iterable<Conversation>;
  set(id: string, value: Conversation): unknown;
}

export interface TaskContext {
  settings?: ResolvedSettings;
  userId?: string;
  temporary: boolean;
  resumeData?: unknown;
  conversationId: string;
  taskId: string;
  prompt: string;
  signal: AbortSignal;
  /** Copy host-selected data. The client has no file path API. */
  publish(name: string, data: string | Uint8Array): void;
}

export interface WebAuth {
  admin?: import("./admin.js").AdminApi;
  login(
    name: string,
    password: string,
    proof?: unknown,
  ): Promise<string | undefined>;
  session(token: string): { id: string; name: string } | undefined;
  logout(token: string): unknown;
  exchange?(token: string): string | undefined;
  canUse(userId: string): boolean;
  onDisabled?(callback: (id: string) => void): () => void;
}

export interface WebOptions {
  requestMemory?(
    context: Pick<
      TaskContext,
      "prompt" | "conversationId" | "taskId" | "settings" | "signal" | "userId"
    >,
  ): RequestMemory | undefined;
  memory?: import("./memories.js").MemoryAccess;
  discord?: import("./connections.js").DiscordAccess;
  workspace?: WorkspaceOptions | import("@hagent/instructions").SharedWorkspace;
  auth?: WebAuth;
  publicOrigin?: string;
  legacyOwnerId?: string;
  turnLimits?: (context: {
    userId?: string;
    conversationId: string;
    taskId: string;
  }) => Limits;
  temporaryTools?: readonly string[];
  agent(context: TaskContext): Omit<Options, "history">;
  store?: WebStore;
  port?: number;
  onError?(error: unknown): void;
}

// A stored user turn is complete only when it ends in a final assistant reply.
// Skip unanswered prompts and their tool messages together on restore.
function completedHistory(history: Message[]) {
  const completed: Message[] = [];
  let start = 0;
  for (const [i, message] of history.entries()) {
    if (message.role === "user" && !message.additional) start = i;
    if (message.role === "assistant" && !message.calls?.length) {
      for (; start <= i; start++) completed.push(history[start]!);
    }
  }
  return completed;
}

function visible(c: Conversation) {
  return {
    id: c.id,
    ...(c.source && { source: c.source }),
    ...(c.chat && { chat: c.chat }),
    temporary: !!c.temporary,
    tasks: c.tasks.map(({ artifacts, checkpoint, images, once, ...task }) => ({
      ...task,
      artifacts: artifacts.map(({ id, name, data }) => ({
        id,
        name,
        size: Buffer.byteLength(data, "base64"),
      })),
    })),
  };
}

export function tasks(
  options: WebOptions,
  notify: (event: unknown, userId?: string) => void,
) {
  const ws =
    options.workspace &&
    ("resolve" in options.workspace
      ? options.workspace
      : workspace(options.workspace));
  const emptyChat = (): ChatSettings => ({ group: null, settings: {} });
  const conversations = new Map<string, Conversation>();
  const active = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  let closed = false;

  const clock = scheduler({
    onError: (e) => options.onError?.(e),
    onEvent: (e) => {
      if (e.status === "completed") clock.delete(e.taskId);
    },
  });
  const timers = new Map<string, string>();
  function unschedule(t: Task) {
    const id = timers.get(t.id);
    if (id) {
      clock.cancel(id);
      clock.delete(id);
      timers.delete(t.id);
    }
  }
  function wake(c: Conversation, t: Task) {
    if (closed || t.status !== "waiting") return;
    t.status = "queued";
    dispatch(c);
  }
  clock.register("wake", ({ data, taskId }) => {
    const [id, tid] = data as string[];
    if (timers.get(tid!) !== taskId) return;
    timers.delete(tid!);
    const c = conversations.get(id!),
      t = c?.tasks.find((t) => t.id === tid);
    if (c && t) wake(c, t);
  });
  function wait(c: Conversation, t: Task) {
    timers.set(
      t.id,
      clock.schedule({
        type: "wake",
        at: t.checkpoint!.wake!.at,
        data: [c.id, t.id],
      }),
    );
  }
  function save(c: Conversation) {
    if (!c.temporary) options.store?.set(c.id, structuredClone(c));
    notify({ conversation: visible(c) }, c.userId);
  }

  // A new host never redispatches a previously accepted operation.
  const migrated = new Set<string>();
  for (const c of options.store?.values() ?? []) {
    if (
      c.format !== 1 ||
      typeof c.id !== "string" ||
      !Array.isArray(c.history) ||
      !Array.isArray(c.tasks) ||
      conversations.has(c.id)
    )
      throw new Error("Unsupported conversation");
    if (c.chat && !ws)
      throw Error("Workspace required for configured conversations");
    const restored = structuredClone({
      ...c,
      history: completedHistory(c.history),
    });
    if (options.auth) {
      if (c.userId === undefined && options.legacyOwnerId) {
        restored.userId = options.legacyOwnerId;
        migrated.add(c.id);
      }
      if (typeof restored.userId !== "string" || !restored.userId.trim())
        throw Error("Missing conversation owner");
    } else if (c.userId !== undefined)
      throw Error("Authentication required for owned conversations");
    conversations.set(c.id, restored);
  }
  for (const c of conversations.values()) {
    let changed = migrated.has(c.id);
    for (const task of c.tasks) {
      if (task.status === "waiting") {
        if (options.auth && options.auth.canUse(c.userId!) !== true) {
          task.status = "cancelled";
          delete task.checkpoint;
          changed = true;
        } else wait(c, task);
      }
      if (["queued", "running", "cancelling"].includes(task.status)) {
        task.status = "interrupted";
        changed = true;
      }
    }
    if (changed) save(c);
  }

  const detach = ws?.attach(
    (user) =>
      Array.from(conversations.values())
        .filter((c) => c.userId === user)
        .map((c) => c.chat ?? emptyChat()),
    (user) => {
      if (!!options.auth !== !!user) return;
      try {
        notify({ workspace: ws.read(user) }, user);
      } catch (error) {
        options.onError?.(error);
      }
    },
  );
  clock.start();
  async function execute(
    c: Conversation,
    t: Task,
    controller: AbortController,
  ) {
    t.status = "running";
    save(c);
    let open = true;
    let capture: (() => Promise<void>) | undefined;
    try {
      if (options.auth && options.auth.canUse(c.userId!) !== true)
        throw Error("Web access revoked");
      const ids = {
        ...(c.userId && { userId: c.userId }),
        conversationId: c.id,
        taskId: t.id,
      };
      const state = (t.checkpoint ??= turn(
        t.prompt,
        c.temporary
          ? { ...options.turnLimits?.(ids), maxResumes: 0 }
          : (options.turnLimits?.(ids) ?? {
              ...options.turnLimits?.(ids),
              maxResumes: 0,
            }),
        c.history,
        t.id,
      ));
      const fresh = () =>
        ws?.resolve(c.userId, c.chat ?? emptyChat(), t.once, !!c.temporary);
      const settings = fresh();
      const agent = options.agent({
        ...(settings && { settings: structuredClone(settings) }),
        temporary: !!c.temporary,
        resumeData: state.wake?.data,
        ...ids,
        prompt: t.prompt,
        signal: controller.signal,
        publish(name, data) {
          if (
            !open ||
            controller.signal.aborted ||
            !name.trim() ||
            /[\x00-\x1f\x7f/\\]/.test(name) ||
            name !== Buffer.from(name).toString()
          )
            throw new Error("Invalid artifact or inactive task");
          t.artifacts.push({
            id: crypto.randomUUID(),
            name,
            data: Buffer.from(data).toString("base64"),
          });
          save(c);
        },
      });
      const signal = agent.signal
        ? AbortSignal.any([controller.signal, agent.signal])
        : controller.signal;
      const bound = bindMemory(agent.provider, {
        settings: fresh,
        open:
          !c.temporary && options.requestMemory
            ? (current) =>
                options.requestMemory!({
                  ...ids,
                  prompt: t.prompt,
                  signal,
                  ...(current && { settings: current }),
                })
            : undefined,
        authorize: () =>
          !options.auth || options.auth.canUse(c.userId!) === true,
        onError: (error) => options.onError?.(error),
      });
      const result = await advance(state, {
        ...agent,
        provider: bound.provider,
        authorize: bound.guard(agent.authorize),
        ...(settings && {
          model: settings.model,
          system: [agent.system, settings.text].filter(Boolean).join("\n\n"),
          tools:
            agent.tools?.filter((tool) => settings.tools.includes(tool.name)) ??
            [],
        }),
        signal,
        ...(t.images && !state.wake && { images: t.images }),
        ...(c.temporary && {
          tools:
            agent.tools?.filter(
              (tool) =>
                options.temporaryTools?.includes(tool.name) &&
                (!settings || settings.tools.includes(tool.name)),
            ) ?? [],
        }),
        onEvent(event) {
          if (!open) return;
          agent.onEvent?.(event);
          if (event.type === "request") {
            t.turns.push({ text: "", tools: [] });
            save(c);
          }
          if (event.type === "text") {
            t.turns.at(-1)!.text += event.delta;
            notify({ id: c.id, task: t.id, delta: event.delta }, c.userId);
          }
          if (event.type === "tool-start") {
            t.turns.at(-1)!.tools.push({ name: event.call.name });
            save(c);
          }
          if (event.type === "tool-end") {
            t.turns.at(-1)!.tools.at(-1)!.output = event.output;
            save(c);
          }
        },
      });
      t.status = result.status;
      // Failed runs may contain a bare prompt or a partially executed tool batch.
      if (result.status === "completed") {
        t.turns.at(-1)!.text = result.text;
        // A resumed prompt belongs to the same committed turn on restore.
        c.history = committedHistory(state);
        capture = () => bound.finish(result.text, signal);
      }
      if (result.error) options.onError?.(result.error);
    } catch (error) {
      t.status = controller.signal.aborted ? "cancelled" : "failed";
      options.onError?.(error);
    } finally {
      open = false;
    }
    if (t.status !== "waiting") delete t.checkpoint;
    delete t.images;
    // An intermediate write can fail the run. Only release the queue once
    // its terminal state (including a failure) has been saved.
    save(c);
    await capture?.();
  }

  function dispatch(c: Conversation) {
    if (
      closed ||
      active.has(c.id) ||
      c.tasks.some((t) => t.status === "waiting")
    )
      return;
    const next = c.tasks.find((t) => t.status === "queued");
    if (!next) return;
    const controller = new AbortController();
    const done = execute(c, next, controller).then(
      () => {
        active.delete(c.id);
        if (next.status === "waiting") {
          wait(c, next);
          return;
        }
        dispatch(c);
      },
      (error) => {
        // Failure to persist the start or terminal state stops dispatch.
        closed = true;
        active.delete(c.id);
        options.onError?.(error);
        notify({ error: "storage" });
      },
    );
    active.set(c.id, { controller, done });
  }

  return {
    configure(userId: string | undefined, body: Record<string, unknown>) {
      if (!ws) throw Error();
      const owned = Array.from(conversations.values()).filter(
        (c) => c.userId === userId,
      );
      if (body.kind === "chat") {
        const c = owned.find((c) => c.id === body.id);
        if (
          !c ||
          c.temporary ||
          active.has(c.id) ||
          c.tasks.some((t) => t.status === "waiting")
        )
          throw Error();
        const chat = {
          group: body.parent as string | null,
          settings: body.settings as Settings,
        };
        if ((c.chat?.group ?? null) !== chat.group && body.confirm !== true)
          throw Error();
        ws.resolve(userId, { ...chat, settings: {} }, chat.settings);
        const next = { ...c, chat };
        save(next);
        c.chat = chat;
      } else {
        ws.edit(
          userId,
          body,
          owned.map((c) => c.chat ?? emptyChat()),
        );
      }
    },
    async purge(userId: string) {
      ws?.purge(userId);
      for (const [id, c] of conversations) {
        if (c.userId !== userId) continue;
        const run = active.get(id);
        run?.controller.abort();
        await run?.done;
        for (const t of c.tasks) unschedule(t);
        if (!c.temporary && options.store && !options.store.delete?.(id))
          throw Error("Cannot purge conversation");
        conversations.delete(id);
      }
    },
    disable(userId: string) {
      for (const c of conversations.values()) {
        if (c.userId !== userId) continue;
        let changed = false;
        for (const t of c.tasks) {
          if (t.status === "waiting" || t.status === "queued") {
            unschedule(t);
            delete t.checkpoint;
            t.status = "cancelled";
            changed = true;
          }
        }
        active.get(c.id)?.controller.abort();
        if (changed) {
          try {
            save(c);
          } catch (error) {
            closed = true;
            options.onError?.(error);
            notify({ error: "storage" });
          }
        }
      }
    },
    memorySource(userId: string | undefined, id: unknown, taskId: unknown) {
      const chat = typeof id === "string" && conversations.get(id);
      if (
        !chat ||
        chat.userId !== userId ||
        chat.temporary ||
        !chat.tasks.some(
          (t) => t.id === taskId && !t.excluded && t.status === "completed",
        )
      )
        throw Error("Unavailable conversation");
      return { id: chat.id, group: chat.chat?.group ?? null };
    },
    owns: (id: string, userId: string | undefined) =>
      conversations.has(id) && conversations.get(id)?.userId === userId,
    snapshot: (userId?: string) => ({
      ...(ws && { workspace: ws.read(userId) }),
      conversations: Array.from(conversations.values())
        .filter((c) => c.userId === userId)
        .map(visible),
      closed,
    }),
    history(
      userId: string | undefined,
      id: string,
      action: unknown,
      taskId: unknown,
      lastTaskId: unknown,
    ) {
      const c = conversations.get(id);
      if (
        !c ||
        closed ||
        c.userId !== userId ||
        c.tasks.at(-1)?.id !== lastTaskId ||
        active.has(id) ||
        c.tasks.some((t) =>
          ["queued", "running", "waiting", "cancelling"].includes(t.status),
        )
      )
        return;
      const completed = c.tasks.filter(
        (t) => !t.excluded && t.status === "completed",
      );
      const index = completed.findIndex((t) => t.id === taskId);
      if (action !== "clear" && index < 0) return;
      const count = action === "clear" ? 0 : index + 1;
      // Commit boundaries include every tool pair and continuation of a single task.
      const ends: number[] = [];
      for (const [i, m] of c.history.entries())
        if (m.role === "assistant" && !m.calls?.length) ends.push(i + 1);
      if (count && ends.length !== completed.length) return;
      const history = c.history.slice(0, count ? ends[count - 1] : 0);
      const retained = new Set(completed.slice(0, count));
      let next: Conversation;
      if (action === "clear" || action === "rewind") {
        next = {
          ...c,
          history,
          tasks: c.tasks.map((t) =>
            retained.has(t) ? t : { ...t, excluded: true },
          ),
        };
      } else if (action === "branch" || action === "side") {
        next = structuredClone({
          ...c,
          id: crypto.randomUUID(),
          history,
          source: { id, kind: action, taskId: completed[index]!.id },
          temporary: !!c.temporary || action === "side",
          tasks: completed
            .slice(0, count)
            .map((t) => ({ ...t, id: crypto.randomUUID(), artifacts: [] })),
        });
      } else return;
      save(next);
      conversations.set(next.id, next);
      return { conversationId: next.id };
    },
    forget(id: string) {
      const c = conversations.get(id);
      if (!c?.temporary || active.has(id)) return false;
      conversations.delete(id);
      notify({ removed: id }, c.userId);
      return true;
    },
    submit(
      prompt: string,
      id?: string,
      temporary = false,
      follow = false,
      images?: ImageInput[],
      userId?: string,
      group?: string | null,
      once?: Settings,
    ) {
      if (closed) throw new Error("Host stopped");
      const c: Conversation | undefined =
        id === undefined
          ? {
              format: 1,
              ...(ws &&
                !temporary && { chat: { group: group ?? null, settings: {} } }),
              ...(userId && { userId }),
              ...(temporary && { temporary: true }),
              id: crypto.randomUUID(),
              tasks: [],
              history: [],
            }
          : conversations.get(id);
      if (!c || c.userId !== userId || (temporary && !c.temporary)) return;
      if (ws) {
        try {
          ws.resolve(userId, c.chat ?? emptyChat(), once, !!c.temporary);
        } catch {
          return;
        }
      } else if (once || group) return;
      const current = c.tasks.find(
        (t) => t.status === "running" || t.status === "waiting",
      );
      if (follow && !once && current?.checkpoint) {
        if (images?.length) throw Error("Attach images to a new task");
        const state = current.checkpoint;
        if (state.status === "waiting" || state.status === "running") {
          state.instructions.push(prompt);
          (current.additions ??= []).push(prompt);
          try {
            save(c);
          } catch (error) {
            state.instructions.pop();
            current.additions.pop();
            throw error;
          }
          if (current.status === "waiting") {
            unschedule(current);
            wake(c, current);
          }
          return { conversationId: c.id, taskId: current.id };
        }
      }
      const task: Task = {
        ...(once && { once }),
        ...(images?.length && { images }),
        id: crypto.randomUUID(),
        prompt,
        createdAt: Date.now(),
        turns: [],
        artifacts: [],
        status: "queued",
      };
      c.tasks.push(task);
      try {
        save(c);
      } catch (error) {
        c.tasks.pop();
        throw error;
      }
      conversations.set(c.id, c);
      dispatch(c);
      return { conversationId: c.id, taskId: task.id };
    },
    cancel(id: string, taskId: string) {
      const c = conversations.get(id);
      const t = c?.tasks.find((t) => t.id === taskId);
      if (!c || !t) return false;
      if (t.status === "running") {
        t.status = "cancelling";
        active.get(id)?.controller.abort();
      } else if (t.status === "waiting") {
        unschedule(t);
        delete t.checkpoint;
        t.status = "cancelled";
        save(c);
        dispatch(c);
        return true;
      } else if (t.status === "queued") t.status = "cancelled";
      else return false;
      save(c);
      return true;
    },
    artifact(id: string, taskId: string, fileId: string) {
      return conversations
        .get(id)
        ?.tasks.find((t) => t.id === taskId)
        ?.artifacts.find((f) => f.id === fileId);
    },
    async stop() {
      detach?.();
      closed = true;
      await clock.stop();
      for (const { controller } of active.values()) controller.abort();
      await Promise.all(Array.from(active.values(), (a) => a.done));
    },
  };
}
