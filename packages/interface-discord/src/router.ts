import type {
  Client,
  Message,
  ChatInputCommandInteraction,
  AutocompleteInteraction,
} from "discord.js";

export interface DiscordRouterOptions {
  client: Client;
  /** Check host permissions before fetching a reference or invoking a handler. */
  allow: (source: Message | ChatInputCommandInteraction | AutocompleteInteraction) => boolean;
  message?: (source: Message) => unknown;
  command?: (source: ChatInputCommandInteraction) => unknown;
  autocomplete?: (source: AutocompleteInteraction) => unknown;
  onError?: (error: unknown) => void;
}

/** Event routing for hosts that own acknowledgement, cancellation and execution. */
export function createDiscordRouter(options: DiscordRouterOptions) {
  const { client } = options;
  let closed = false;
  function report(error: unknown) {
    try {
      void Promise.resolve(options.onError?.(error)).catch(() => {});
    } catch {
      // A reporting failure must not dispatch the event a second time.
    }
  }
  function dispatch<T extends Message | ChatInputCommandInteraction | AutocompleteInteraction>(
    handler: ((source: T) => unknown) | undefined,
    source: T,
  ) {
    if (closed || !handler) return;
    try {
      if (options.allow(source) === true)
        void Promise.resolve(handler(source)).catch(report);
    } catch (error) {
      report(error);
    }
  }
  function message(source: Message) {
    if (!source.author.bot && client.user) dispatch(options.message, source);
  }
  function interaction(source: import("discord.js").Interaction) {
    if (source.isChatInputCommand()) dispatch(options.command, source);
    else if (source.isAutocomplete()) dispatch(options.autocomplete, source);
  }
  if (options.message) client.on("messageCreate", message);
  if (options.command || options.autocomplete)
    client.on("interactionCreate", interaction);
  return {
    close() {
      if (closed) return;
      closed = true;
      if (options.message) client.off("messageCreate", message);
      if (options.command || options.autocomplete)
        client.off("interactionCreate", interaction);
    },
  };
}

/** Match literal mention tokens outside escapes and inline or fenced code. */
export function hasDiscordMention(content: string, botId: string) {
  if (typeof content !== "string" || !botId) return false;
  let delimiter = 0;
  for (const [token, id] of content.matchAll(/\\[^\n]|\x60+|<@!?(\d+)>/g)) {
    if (token[0] === "\x60") {
      if (!delimiter) delimiter = token.length;
      else if (token.length === delimiter) delimiter = 0;
    } else if (!delimiter && id === botId) return true;
  }
  return false;
}

/** Call only after checking channel access. No cross-channel reference fetches. */
export async function discordAddress(
  source: Message,
  botId: string,
  options: { raw?: boolean; replies?: boolean } = {},
) {
  const parsedMention = source.mentions.users.has(botId);
  const rawMention = !!options.raw && hasDiscordMention(source.content, botId);
  let replyToBot = false, replyLookupFailed = false;
  const ref = source.reference;
  if (!parsedMention && !rawMention && options.replies !== false &&
      ref?.messageId && (!ref.channelId || ref.channelId === source.channelId)) {
    try {
      replyToBot = (await source.fetchReference()).author.id === botId;
    } catch {
      replyLookupFailed = true;
    }
  }
  const via = parsedMention ? "mention" : rawMention ? "raw_mention" : replyToBot ? "reply" : undefined;
  return { via, parsedMention, rawMention, replyToBot, replyLookupFailed } as const;
}
