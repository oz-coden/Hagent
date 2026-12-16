import type { Context } from "./index.js";

export interface Excerpt {
  guildId: string;
  channelId: string;
  messageId: string;
  text: string;
}

export interface ExcerptState {
  format: 1;
  owner: string;
  enabled: boolean;
  revision: string;
  entries: Excerpt[];
}

export interface ExcerptOptions {
  store: {
    get(id: string): ExcerptState | undefined;
    set(id: string, value: ExcerptState): unknown;
    delete(id: string): boolean;
  };
  /** Check current channel visibility, source validity and host policy. */
  allow(
    ctx: Context,
    operation: "read" | "save",
    messageId: string,
    quote?: string,
  ): boolean;
  /** Return a contiguous quote, never a paraphrase. */
  select(
    text: string,
    signal: AbortSignal,
  ): string | undefined | Promise<string | undefined>;
}

const words = new Intl.Segmenter("ja", { granularity: "word" });
function terms(text: string) {
  const tokens = new Set<string>();
  for (const part of words.segment(text.normalize("NFKC").toLowerCase()))
    if (part.isWordLike && part.segment.length > 1) tokens.add(part.segment);
  return tokens;
}

/** Dedicated, single-writer store keyed by the authenticated Discord user ID. */
export function discordExcerpts({ store, allow, select }: ExcerptOptions) {
  function state(owner: string) {
    if (!owner.trim()) throw Error("Missing Discord user");
    const row = store.get(owner);
    if (row && (row.format !== 1 || row.owner !== owner || !row.revision))
      throw Error("Invalid excerpt record");
    return row;
  }
  function write(owner: string, enabled: boolean, entries: Excerpt[]) {
    store.set(owner, {
      format: 1,
      owner,
      enabled,
      entries,
      revision: crypto.randomUUID(),
    });
  }
  return {
    enabled: (owner: string) => state(owner)?.enabled === true,
    setEnabled(owner: string, enabled: boolean) {
      if (typeof enabled !== "boolean") throw Error("Expected boolean");
      write(owner, enabled, state(owner)?.entries ?? []);
    },
    list: (owner: string) => structuredClone(state(owner)?.entries ?? []),
    remove(owner: string, messageId: string) {
      const row = state(owner);
      if (row)
        write(
          owner,
          row.enabled,
          row.entries.filter((e) => e.messageId !== messageId),
        );
    },
    forget: (owner: string) => store.delete(owner),
    prepare(ctx: Context) {
      const { source, userId, channelId, signal, prompt } = ctx;
      const { guildId, id: messageId } = source;
      if (
        !guildId ||
        ctx.temporary ||
        ctx.ephemeral ||
        ctx.settings?.memory === false ||
        signal.aborted ||
        !messageId ||
        !channelId
      )
        return;
      const row = state(userId);
      if (row?.enabled !== true) return;
      const query = terms(prompt);
      const quotes = row.entries
        .filter(
          (e) =>
            e.guildId === guildId &&
            e.channelId === channelId &&
            e.messageId !== messageId &&
            allow(ctx, "read", e.messageId, e.text) === true,
        )
        .map((e) => ({
          text: e.text,
          score: [...terms(e.text)].filter((t) => query.has(t)).length,
        }))
        .filter((e) => e.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3)
        .map((e) => e.text);
      const revision = row.revision;
      // Slash input is not a public message, even when its reply is public.
      const original = "commandName" in source ? undefined : source.content;
      return {
        quotes,
        async capture(current: () => boolean) {
          function permitted(quote?: string) {
            return (
              !signal.aborted &&
              current() &&
              state(userId)?.revision === revision &&
              allow(ctx, "save", messageId, quote) === true
            );
          }
          if (!original || !permitted()) return;
          const text = (await select(prompt, signal))?.trim();
          if (
            !text ||
            text.length > 240 ||
            !prompt.includes(text) ||
            !original.includes(text) ||
            !permitted(text)
          )
            return;
          const latest = state(userId);
          if (
            latest?.revision !== revision ||
            latest.enabled !== true ||
            latest.entries.some(
              (e) =>
                e.messageId === messageId ||
                (e.guildId === guildId &&
                  e.channelId === channelId &&
                  e.text === text),
            )
          )
            return;
          write(userId, true, [
            { guildId, channelId, messageId, text },
            ...latest.entries.slice(0, 99),
          ]);
        },
      };
    },
  };
}
