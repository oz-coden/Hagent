// Attach to a logged-in discord.js Client. The host owns command deployment,
// authorization, the provider, the SQLite connection and the Client lifecycle.
import { SlashCommandBuilder } from "discord.js";
import {
  createDiscordInterface,
  discordImages,
} from "@hargeness/interface-discord";
import { scheduler } from "@hargeness/scheduler";
import { scheduleTools } from "@hargeness/turns";

export const commands = [
  new SlashCommandBuilder()
    .setName("ask")
    .setDescription("質問する")
    .addStringOption((o) =>
      o.setName("prompt").setDescription("依頼").setRequired(true),
    )
    .addBooleanOption((o) =>
      o.setName("temporary").setDescription("履歴を参照しない"),
    )
    .addBooleanOption((o) =>
      o.setName("ephemeral").setDescription("本人だけに表示"),
    )
    .addAttachmentOption((o) => o.setName("image").setDescription("画像")),
  new SlashCommandBuilder()
    .setName("cancel")
    .setDescription("依頼を取り消す")
    .addStringOption((o) => o.setName("id").setDescription("依頼 ID")),
].map((c) => c.toJSON());

export function attach({
  client,
  db,
  channelId,
  userId,
  provider,
  model,
  visionModel,
  onError = console.error,
}) {
  const clock = scheduler({
    store: db.table("notifications:" + channelId + ":" + userId),
    onError,
    onEvent: (e) => {
      if (e.status === "failed" || e.status === "interrupted") onError(e);
    },
  });
  clock.register("notify", async ({ data, signal }) => {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isSendable()) throw Error("Notification channel unavailable");
    signal.throwIfAborted();
    await channel.send({ content: data, allowedMentions: { parse: [] } });
  });
  const tools = scheduleTools(
    clock,
    ["create", "list", "cancel"],
    (_, job, spec) => {
      if (!spec) return job?.spec.type === "notify";
      return (
        spec.type === "notify" &&
        typeof spec.data === "string" &&
        spec.data.length > 0 &&
        spec.data.length <= 1900 &&
        Number.isSafeInteger(spec.after) &&
        spec.after > 0 &&
        spec.after <= 30 * 86400000 &&
        clock.list((j) => j.state === "active").length < 2
      );
    },
  );
  const bot = createDiscordInterface({
    client,
    onError,
    allow: (ctx) => ctx.channelId === channelId && ctx.userId === userId,
    images: (ctx) => discordImages(ctx),
    response: { stream: true },
    agent: (ctx) => ({
      provider,
      model,
      vision: () => visionModel ?? true,
      system:
        "For a requested reminder use schedule_create with type notify, data set to the message string, and after in milliseconds.",
      tools: ctx.ephemeral || ctx.temporary ? [] : tools,
      maxTurns: 10,
      maxCalls: 10,
    }),
  });
  clock.start();
  return {
    clock,
    async close() {
      await bot.close();
      await clock.stop();
    },
  };
}
