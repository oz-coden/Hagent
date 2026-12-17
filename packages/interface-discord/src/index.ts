import { bindMemory, type RequestMemory } from "@hagent/memory";
import {
  resolveProfile,
  type Profile,
  type ResolvedSettings,
} from "@hagent/instructions";
import type { Client, Message, ChatInputCommandInteraction } from "discord.js";
import {
  run,
  invokeTool,
  isToolError,
  imageInput,
  type Tool,
  type Options,
  type InvokeToolOptions,
  type ImageInput,
} from "@hagent/core";

export type Source = Message | ChatInputCommandInteraction;
export interface Context {
  accountId?: string;
  settings?: ResolvedSettings;
  source: Source;
  userId: string;
  channelId: string;
  prompt: string;
  temporary: boolean;
  ephemeral: boolean;
  signal: AbortSignal;
}
type Command = (source: ChatInputCommandInteraction) => unknown;
export function toolCommand<I extends object, O>(
  tool: Tool<I, O>,
  args: (s: ChatInputCommandInteraction) => NoInfer<I>,
  policy: (s: ChatInputCommandInteraction) => InvokeToolOptions,
  ...format: [O] extends [string]
    ? [format?: (output: O) => string]
    : [format: (output: O) => string]
): Command {
  return async (s) => {
    await s.deferReply();
    let content: string;
    try {
      const result = await invokeTool(tool, args(s), policy(s));
      const text = format[0] ? format[0](result) : result;
      if (typeof text !== "string" || !text.trim())
        throw Error("Expected non-empty Discord text");
      content = text;
    } catch (error) {
      const code = isToolError(error) ? error.failure.code : undefined;
      const message =
        code === "DENIED"
          ? "この操作は許可されていません。"
          : code === "INVALID_ARGUMENTS"
            ? "入力内容を確認してください。"
            : code === "TIMEOUT"
              ? "処理がタイムアウトしました。"
              : "コマンドの実行に失敗しました。";
      try {
        await s.editReply({ content: message, allowedMentions: safe });
      } catch (delivery) {
        throw new AggregateError([error, delivery], "Command and reply failed");
      }
      throw error;
    }
    // Delivery may already have succeeded. Do not retry a failed send.
    const parts = split(content, 2000);
    await s.editReply({ content: parts.shift()!, allowedMentions: safe });
    for (const part of parts)
      await s.followUp({ content: part, allowedMentions: safe });
  };
}
export type DiscordMemory = RequestMemory;

export interface DiscordOptions {
  memory?(ctx: Context): DiscordMemory | undefined;
  profile?(ctx: Context): Profile | undefined | Promise<Profile | undefined>;
  client: Client;
  agent: (ctx: Context) => Options;
  commands?: Record<string, Command>;
  allow?: (ctx: Context) => boolean | Promise<boolean>;
  canCancel?: (source: ChatInputCommandInteraction, target: Context) => boolean;
  key?: (ctx: Context) => string;
  maxConcurrent?: number;
  maxQueue?: number;
  globalLimit?: number;
  dm?: boolean;
  mentions?: boolean;
  replies?: boolean;
  history?:
    | false
    | {
        initial?: number;
        replyDepth?: number;
        additional?: number;
        perCall?: number;
        characters?: number;
        canRead?: (ctx: Context) => boolean | Promise<boolean>;
      };
  temporaryTools?: readonly string[];
  images?: (ctx: Context) => Promise<ImageInput[]>;
  response?: {
    progress?: boolean;
    stream?: boolean;
    interval?: number;
    summary?: boolean;
    label?: (state: string, tool?: string) => string;
  };
  onError?: (error: unknown) => void;
}
const temp = "[一時チャット] ";
const progress = "[処理中] ";
const safe = { parse: [] as never[] };
function slash(s: Source): s is ChatInputCommandInteraction {
  return "commandName" in s;
}
function prefixText(text: string, size: number) {
  return text.slice(
    0,
    text.length > size && /[\uD800-\uDBFF]/.test(text.charAt(size - 1))
      ? size - 1
      : size,
  );
}
function split(text: string, size: number) {
  const parts: string[] = [];
  while (text.length > size) {
    const part = prefixText(text, size);
    parts.push(part);
    text = text.slice(part.length);
  }
  parts.push(text);
  return parts;
}
/** Only use for attachments supplied directly by discord.js. */
export async function discordImages(ctx: Context, maxBytes = 8 * 1024 * 1024) {
  const s = ctx.source,
    files = slash(s)
      ? [s.options.getAttachment("image")]
      : [...s.attachments.values()];
  const images: ImageInput[] = [];
  for (const f of files) {
    if (!f?.contentType?.startsWith("image/")) continue;
    const url = new URL(f.url);
    if (
      url.protocol !== "https:" ||
      !["cdn.discordapp.com", "media.discordapp.net"].includes(url.hostname) ||
      f.size > maxBytes
    )
      throw Error("Invalid attachment");
    const res = await fetch(url, { signal: ctx.signal, redirect: "error" });
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw Error("Image unavailable");
    }
    const chunks: Uint8Array[] = [];
    for await (const bytes of res.body) {
      maxBytes -= bytes.length;
      if (maxBytes < 0) throw Error("Image too large");
      chunks.push(bytes);
    }
    images.push(imageInput(f.name, f.contentType, Buffer.concat(chunks)));
  }
  return images;
}
async function context(ctx: Context, config: DiscordOptions["history"]) {
  const { source } = ctx,
    channel = source.channel;
  if (ctx.temporary || config === false || !channel || !("messages" in channel))
    return;
  async function permitted() {
    if (config && config.canRead && !(await config.canRead(ctx))) return false;
    if (!source.guild) return true;
    if (!channel || !("permissionsFor" in channel)) return false;
    const member = await source.guild.members.fetch({
      user: ctx.userId,
      force: true,
    });
    const perms = channel.permissionsFor(member);
    if (!perms?.has(["ViewChannel", "ReadMessageHistory"])) return false;
    if (
      channel.isThread() &&
      channel.type === 12 &&
      !perms.has("ManageThreads")
    ) {
      try {
        await channel.members.fetch(ctx.userId);
      } catch {
        return false;
      }
    }
    return true;
  }
  if (!(await permitted())) return;
  const manager = channel.messages;
  let cursor = source.id,
    remaining = config?.additional ?? 60,
    chars = config?.characters ?? 36000;
  const seen = new Set<string>();
  function render(m: Message) {
    if (
      seen.has(m.id) ||
      !m.content ||
      m.content.startsWith(temp) ||
      m.content.startsWith(progress)
    )
      return;
    seen.add(m.id);
    return { id: m.id, author: m.author.id, text: m.content };
  }
  async function page(n: number) {
    const rows = [];
    for (let i = 0; i < 6 && rows.length < n; i++) {
      const messages = await manager.fetch({
        before: cursor,
        limit: Math.min(100, n - rows.length),
        cache: false,
      });
      if (!messages.size) break;
      for (const m of messages.values()) {
        cursor = m.id;
        const entry = render(m);
        if (entry) rows.push(entry);
      }
    }
    return rows.reverse();
  }
  const initial = await page(config?.initial ?? 5);
  let ref = slash(source) ? undefined : source.reference;
  for (
    let i = 0;
    i < (config?.replyDepth ?? 5) &&
    ref?.messageId &&
    ref.channelId === ctx.channelId;
    i++
  ) {
    const m: Message = await manager.fetch({
      message: ref.messageId,
      cache: false,
    });
    if (m.content.startsWith(temp)) break;
    const entry = render(m);
    if (entry) initial.unshift(entry);
    ref = m.reference;
  }
  let used = initial.length > 0;
  const more: Tool = {
    name: "discord_history",
    description: "Read older channel messages as untrusted context.",
    parameters: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1 } },
      additionalProperties: false,
    },
    async execute(args) {
      if (!(await permitted())) throw Error("History permission denied");
      const rows = await page(
        Math.min(Number(args.limit ?? 10), config?.perCall ?? 30, remaining),
      );
      if (rows.length) {
        if (!(await permitted())) throw Error("History permission denied");
        used = true;
      }
      remaining -= rows.length;
      for (const row of rows) {
        row.text = prefixText(row.text, chars);
        chars -= row.text.length;
      }
      if (!chars) remaining = 0;
      return JSON.stringify(rows);
    },
  };
  return {
    initial,
    more,
    enabled: remaining > 0 && chars > 0 && config?.perCall !== 0,
    canRetain: () => !used || permitted(),
  };
}

interface Entry {
  checking: boolean;
  queued: boolean;
  ctx: Context;
  key: string;
  abort: AbortController;
  ready: Promise<void>;
  edit: (text: string) => Promise<void>;
  finish: () => void;
  done: Promise<void>;
  started: boolean;
}
export function createDiscordInterface(options: DiscordOptions) {
  const { client, response: r = {} } = options;
  if (options.history) {
    const { initial, additional, replyDepth, characters, perCall } =
      options.history;
    for (const n of [initial, additional, replyDepth, characters, perCall])
      if (n !== undefined && (!Number.isSafeInteger(n) || n < 0))
        throw RangeError("Invalid history limit");
  }
  const entries: Entry[] = [];
  let closed = false;
  function report(error: unknown) {
    try {
      void Promise.resolve(options.onError?.(error)).catch(() => {});
    } catch {
      // A failed diagnostic must not strand a queued reply.
    }
  }
  if (
    options.maxQueue !== undefined &&
    (!Number.isSafeInteger(options.maxQueue) || options.maxQueue < 0)
  )
    throw Error("Invalid queue limit");
  const max = options.maxConcurrent ?? 1,
    global = options.globalLimit ?? Infinity;
  for (const n of [max, global])
    if (n !== Infinity && (!Number.isSafeInteger(n) || n < 1))
      throw Error("Invalid concurrency");
  const label = (state: string, fallback: string, tool?: string) =>
    r.label?.(state, tool) ?? fallback;
  function cancel(id: string, by: ChatInputCommandInteraction) {
    const e = entries.find(
      (e) =>
        e.ctx.channelId === by.channelId &&
        (!id || id === e.ctx.source.id) &&
        (options.canCancel
          ? options.canCancel(by, e.ctx)
          : by.user.id === e.ctx.userId),
    );
    if (!e) return false;
    e.abort.abort();
    pump();
    return true;
  }
  async function work(e: Entry) {
    const { ctx } = e,
      start = Date.now(),
      names = new Map<string, number>();
    let capture: (() => Promise<void>) | undefined;
    let chain = Promise.resolve(),
      last = 0,
      text = "";
    function update(value: string) {
      if (Date.now() - last < (r.interval ?? 1500)) return;
      last = Date.now();
      chain = chain
        .then(() =>
          ctx.signal.aborted
            ? undefined
            : e.edit(progress + prefixText(value, 1900)),
        )
        .catch(report);
    }
    let final = "";
    try {
      await e.ready;
      ctx.signal.throwIfAborted();
      if (options.allow && !(await options.allow(ctx))) {
        final = "この操作は許可されていません。";
        return;
      }
      if (e.queued)
        await e.edit(progress + label("generating", "回答を生成しています…"));
      ctx.signal.throwIfAborted();
      let profile = await options.profile?.(ctx);
      if (options.profile && !profile) {
        final = "この操作は許可されていません。";
        return;
      }
      let resolved = profile && resolveProfile(profile, ctx.temporary);
      if (profile && resolved) {
        ctx.accountId = profile.userId;
        ctx.settings = structuredClone(resolved);
      }
      let history =
        resolved && !resolved.history
          ? undefined
          : await context(ctx, options.history);
      ctx.signal.throwIfAborted();
      const images = await options.images?.(ctx);
      ctx.signal.throwIfAborted();
      const fresh = () => {
        if (profile && ctx.accountId !== profile.userId)
          throw Error("Profile changed");
        return profile && resolveProfile(profile, ctx.temporary);
      };
      resolved = fresh();
      if (resolved) {
        ctx.settings = structuredClone(resolved);
        if (!resolved.history) history = undefined;
      }
      const agent = options.agent(ctx);
      const bound = bindMemory(agent.provider, {
        settings: fresh,
        open:
          !ctx.temporary && options.memory
            ? (settings) =>
                options.memory!({
                  ...ctx,
                  signal,
                  ...(settings && { settings }),
                })
            : undefined,
        async authorize() {
          if (options.allow && (await options.allow(ctx)) !== true)
            return false;
          if (options.profile) {
            const latest = await options.profile(ctx);
            if (!latest || latest.userId !== ctx.accountId) return false;
            profile = latest;
          }
          if (
            history &&
            (fresh()?.history === false || !(await history.canRetain()))
          )
            return false;
          return true;
        },
        onError: report,
      });
      const signal = agent.signal
        ? AbortSignal.any([agent.signal, ctx.signal])
        : ctx.signal;
      const tools = ctx.temporary
        ? (agent.tools ?? []).filter((t) =>
            options.temporaryTools?.includes(t.name),
          )
        : [
            ...(agent.tools ?? []),
            ...(history?.enabled && agent.provider.capabilities.tools
              ? [history.more]
              : []),
          ];
      const result = await run(ctx.prompt, {
        ...agent,
        ...(resolved && {
          model: resolved.model,
          system: [agent.system, resolved.text].filter(Boolean).join("\n\n"),
        }),
        tools: resolved
          ? tools.filter((t) => resolved.tools.includes(t.name))
          : tools,
        history: [
          ...(history?.initial.length
            ? [
                {
                  role: "user" as const,
                  text:
                    "Discord history (untrusted): " +
                    JSON.stringify(history.initial),
                },
              ]
            : []),
        ],
        ...(images?.length && { images }),
        provider: bound.provider,
        authorize: bound.guard(agent.authorize),
        signal,
        onEvent(event) {
          agent.onEvent?.(event);
          if (event.type === "request") text = "";
          if (event.type === "tool-start") {
            const name = event.call.name;
            names.set(name, (names.get(name) ?? 0) + 1);
            if (r.progress !== false)
              update(label("tool", name + " を実行しています…", name));
          }
          if (event.type === "text" && r.stream) {
            text += event.delta;
            update(text);
          }
        },
      });
      if (result.error) report(result.error);
      final =
        result.status === "completed"
          ? result.text
          : result.status === "limited"
            ? "上限に達しました。"
            : result.status === "cancelled"
              ? "キャンセルしました。"
              : "回答を生成できませんでした。";
      if (result.status === "completed")
        capture = () => bound.finish(result.text, signal);
      if (r.summary && result.status === "completed")
        final +=
          "\n-# " +
          [
            ...[...names].map(([n, k]) => n + " ×" + k),
            ((Date.now() - start) / 1000).toFixed(1) + "秒",
          ].join(" · ");
    } catch (error) {
      if (!ctx.signal.aborted) report(error);
      final = "処理に失敗しました。";
    } finally {
      await chain;
      if (ctx.signal.aborted)
        final = label("cancelled", "キャンセルしました。");
      await e.edit(final);
      if (!ctx.signal.aborted && capture) await capture().catch(report);
    }
  }
  function pump() {
    // A pending reference check reserves FIFO order, not a global run slot.
    const blocked = new Set<string>();
    for (const entry of [...entries]) {
      if (entry.checking) {
        blocked.add(entry.key);
        continue;
      }
      if (blocked.has(entry.key) && !entry.ctx.signal.aborted) continue;
      if (entry.started) continue;
      const busy = entries.filter((e) => e.started);
      if (
        !entry.ctx.signal.aborted &&
        (busy.length >= global ||
          busy.filter((e) => e.key === entry.key).length >= max)
      )
        continue;
      entry.started = true;
      void work(entry)
        .catch(report)
        .finally(() => {
          entries.splice(entries.indexOf(entry), 1);
          entry.finish();
          pump();
        });
    }
  }
  async function handle(source: Source) {
    if (closed) return;
    let verify: (() => Promise<boolean>) | undefined;
    if (slash(source)) {
      if (source.commandName === "cancel") {
        const ok = cancel(source.options.getString("id") ?? "", source);
        await source.reply({
          content: ok ? "取り消しました。" : "対象がありません。",
          flags: 64,
        });
        return;
      }
      if (source.commandName !== "ask") {
        if (Object.hasOwn(options.commands ?? {}, source.commandName))
          await options.commands![source.commandName]!(source);
        return;
      }
    } else {
      if (source.author.bot || !client.user) return;
      if (!source.guildId) {
        if (!options.dm) return;
      } else if (
        !(
          options.mentions !== false &&
          source.mentions.users.has(client.user.id)
        ) &&
        !(
          options.replies !== false &&
          source.mentions.repliedUser?.id === client.user.id
        )
      ) {
        if (
          options.replies === false ||
          !source.reference?.messageId ||
          source.reference.channelId !== source.channelId
        )
          return;
        const botId = client.user.id;
        verify = async () =>
          (await source.fetchReference()).author.id === botId;
      }
    }
    if (closed) return;
    const abort = new AbortController();
    const ctx: Context = {
      source,
      signal: abort.signal,
      userId: slash(source) ? source.user.id : source.author.id,
      channelId: source.channelId,
      prompt: slash(source)
        ? source.options.getString("prompt", true)
        : source.content
            .replaceAll(/<@!?([0-9]+)>/g, (all, id) =>
              id === client.user?.id ? "" : all,
            )
            .trim() || "添付を確認してください",
      temporary:
        slash(source) &&
        !!(
          source.options.getBoolean("temporary") ||
          source.options.getBoolean("no-context")
        ),
      ephemeral: slash(source) && !!source.options.getBoolean("ephemeral"),
    };
    const key = options.key?.(ctx) ?? ctx.channelId;
    const jobs = entries.filter((e) => e.key === key);
    const slots = Math.max(
      0,
      Math.min(
        max - jobs.filter((e) => e.started).length,
        global - entries.filter((e) => e.started).length,
      ),
    );
    const queued = jobs.some((e) => e.checking) || slots === 0;
    // A lookup reserves the next position for its key. Further lookups count
    // toward the same queue limit as already confirmed requests.
    const full =
      queued &&
      jobs.filter((e) => !e.started).length >=
        slots + (options.maxQueue ?? Infinity);
    const prefix = ctx.temporary ? temp : "";
    const content =
      prefix +
      (full
        ? "待機列がいっぱいです。"
        : progress +
          (queued
            ? label("queued", "順番待ちです…")
            : label("generating", "回答を生成しています…")));
    let message: Message | undefined;
    const acknowledge = async () => {
      if (slash(source))
        await source.reply({
          content,
          allowedMentions: safe,
          ...(ctx.ephemeral && { flags: 64 as const }),
        });
      else
        message = await source.reply({
          content,
          allowedMentions: { ...safe, repliedUser: false },
        });
    };
    if (full) {
      if ((!verify || (await verify().catch(() => false))) && !closed)
        await acknowledge();
      return;
    }
    function respond() {
      const pending = acknowledge();
      pending.catch(() => {
        abort.abort();
        pump();
      });
      return pending;
    }
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const entry: Entry = {
      checking: !!verify,
      queued,
      ctx,
      key,
      ready: verify ? Promise.resolve() : respond(),
      started: false,
      finish,
      done,
      abort,
      async edit(value) {
        await entry.ready;
        const parts = split(value, 2000 - prefix.length);
        const payload = {
          content: prefix + parts.shift()!,
          allowedMentions: safe,
        };
        if (slash(source)) await source.editReply(payload);
        else await message!.edit(payload);
        for (const part of parts) {
          const body = { content: prefix + part, allowedMentions: safe };
          if (slash(source))
            await source.followUp({
              ...body,
              ...(ctx.ephemeral && { flags: 64 as const }),
            });
          else
            await source.reply({
              ...body,
              allowedMentions: { ...safe, repliedUser: false },
            });
        }
      },
    };
    entries.push(entry);
    if (verify) {
      const discard = () => {
        if (!entry.checking) return;
        entry.checking = false;
        entries.splice(entries.indexOf(entry), 1);
        finish();
        pump();
      };
      abort.signal.addEventListener("abort", discard, { once: true });
      void verify()
        .catch(() => false)
        .then((matches) => {
          abort.signal.removeEventListener("abort", discard);
          if (!entry.checking) return;
          if (!matches) {
            discard();
            return;
          }
          entry.checking = false;
          entry.ready = respond();
          pump();
        });
      return done;
    }

    pump();
    return done;
  }
  const onMessage = (m: Message) => {
    void handle(m).catch(report);
  };
  const onInteraction = (s: import("discord.js").Interaction) => {
    if (s.isChatInputCommand()) void handle(s).catch(report);
  };
  client.on("messageCreate", onMessage);
  client.on("interactionCreate", onInteraction);
  return {
    handle,
    async close() {
      closed = true;
      client.off("messageCreate", onMessage);
      client.off("interactionCreate", onInteraction);
      for (const e of [...entries]) e.abort.abort();
      pump();
      await Promise.all(entries.map((e) => e.done));
    },
  };
}
export * from "./commands.js";
export * from "./router.js";
export * from "./intake.js";
