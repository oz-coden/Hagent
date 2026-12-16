import {
  SlashCommandBuilder,
  type ChatInputCommandInteraction as Interaction,
} from "discord.js";
import type { Profile } from "@hagent/instructions";
export interface InstructionView {
  list(): { id: string; text: string; enabled: boolean; title?: string }[];
  add(text: string, options: { title?: string }): unknown;
  update(
    id: string,
    patch: { title?: string; text?: string; enabled?: boolean },
  ): unknown;
  delete(id: string): unknown;
}
export type Target = "personal" | "discord" | "server" | "channel" | "thread";
export interface ManagementOptions {
  /** Return a view only after checking host policy and the current Discord permissions. */
  instructions?(
    source: Interaction,
    target: Target,
    action: string,
  ): InstructionView | undefined | Promise<InstructionView | undefined>;
  profile?(
    source: Interaction,
  ): Profile | undefined | Promise<Profile | undefined>;
  links?: { redeem(external: string, code: string): void };
  usage?(source: Interaction): string | Promise<string>;
  excerpts?: ReturnType<typeof import("./excerpts.js").discordExcerpts>;
  memory?(source: Interaction): string | Promise<string>;
}
function required(value: string | null) {
  if (!value?.trim()) throw Error();
  return value;
}
export function managementCommands(options: ManagementOptions) {
  const definitions: ReturnType<SlashCommandBuilder["toJSON"]>[] = [];
  const commands: Record<string, (source: Interaction) => Promise<void>> = {};
  function add(
    builder: SlashCommandBuilder,
    handle: (s: Interaction) => Promise<string>,
  ) {
    definitions.push(builder.toJSON());
    commands[builder.name] = async (s) => {
      await s.deferReply({ flags: 64 });
      let content: string;
      try {
        content = required(await handle(s));
      } catch {
        content = "操作できません。入力内容と権限を確認してください。";
      }
      const allowedMentions = { parse: [] as never[] };
      let first = true;
      while (content) {
        const end =
          content.length > 1900 && /[\uD800-\uDBFF]/.test(content[1899]!)
            ? 1899
            : 1900;
        const payload = { content: content.slice(0, end), allowedMentions };
        if (first) await s.editReply(payload);
        else await s.followUp({ ...payload, flags: 64 });
        first = false;
        content = content.slice(end);
      }
    };
  }
  if (options.instructions) {
    const builder = new SlashCommandBuilder()
      .setName("instruction")
      .setDescription("カスタム指示の管理");
    for (const action of [
      "add",
      "list",
      "edit",
      "enable",
      "disable",
      "delete",
      "manage",
    ]) {
      builder.addSubcommand((sub) => {
        sub.setName(action).setDescription("指示の管理 · " + action);
        if (!["add", "list", "manage"].includes(action))
          sub.addStringOption((o) =>
            o.setName("id").setDescription("項目 ID").setRequired(true),
          );
        if (action === "add" || action === "edit")
          sub
            .addStringOption((o) =>
              o.setName("text").setDescription("本文").setRequired(true),
            )
            .addStringOption((o) =>
              o.setName("title").setDescription("タイトル"),
            );
        sub.addStringOption((o) =>
          o
            .setName("scope")
            .setDescription("適用先")
            .addChoices(
              ...["personal", "discord", "server", "channel", "thread"].map(
                (value) => ({ name: value, value }),
              ),
            ),
        );
        return sub;
      });
    }
    add(builder, async (s) => {
      const op = s.options.getSubcommand(),
        target = s.options.getString("scope") ?? "personal";
      if (
        !["personal", "discord", "server", "channel", "thread"].includes(target)
      )
        throw Error();
      if (!["personal", "discord"].includes(target) && !s.guildId)
        throw Error();
      if (target === "thread" && !s.channel?.isThread()) throw Error();
      const view = await options.instructions!(s, target as Target, op);
      if (!view) throw Error();
      const get = (name: string) => required(s.options.getString(name));
      if (op === "list" || op === "manage") {
        const entries = view
          .list()
          .map((i) =>
            [i.enabled ? "有効" : "無効", i.id, i.title ?? "", i.text].join(
              " · ",
            ),
          );
        return [
          target,
          ...(entries.length ? entries : ["指示はありません。"]),
          ...(op === "manage"
            ? [
                "項目 ID を指定して edit / enable / disable / delete を実行できます。",
              ]
            : []),
        ].join("\n");
      }
      if (op === "add" || op === "edit") {
        const title = s.options.getString("title"),
          text = get("text"),
          fields = title ? { title } : {};
        if (op === "add") view.add(text, fields);
        else view.update(get("id"), { text, ...fields });
      } else if (op === "delete") view.delete(get("id"));
      else if (op === "enable" || op === "disable")
        view.update(get("id"), { enabled: op === "enable" });
      else throw Error();
      return "指示を更新しました。";
    });
  }
  if (options.links) {
    const b = new SlashCommandBuilder()
      .setName("account")
      .setDescription("アカウント連携");
    b.addSubcommand((sub) =>
      sub
        .setName("link")
        .setDescription("Web の確認コードで連携")
        .addStringOption((o) =>
          o.setName("code").setDescription("確認コード").setRequired(true),
        ),
    );
    add(b, async (s) => {
      if (s.options.getSubcommand() !== "link") throw Error();
      options.links!.redeem(s.user.id, required(s.options.getString("code")));
      return "アカウントを連携しました。";
    });
  }
  if (options.profile) {
    for (const name of ["model", "preset"]) {
      const b = new SlashCommandBuilder()
        .setName(name)
        .setDescription("個人設定");
      b.addSubcommand((sub) =>
        sub.setName("manage").setDescription("利用可能な候補"),
      );
      b.addSubcommand((sub) =>
        sub
          .setName("select")
          .setDescription("設定を選択")
          .addStringOption((o) =>
            o.setName("id").setDescription("候補 ID").setRequired(true),
          ),
      );
      b.addSubcommand((sub) =>
        sub.setName("reset").setDescription("選択を解除"),
      );
      add(b, async (s) => {
        const profile = await options.profile!(s);
        if (!profile || profile.authorize(profile.userId) !== true)
          throw Error();
        const { userId, workspace } = profile,
          { state, catalog } = workspace.read(userId);
        const items =
          name === "model"
            ? catalog.models
            : [...(catalog.presets ?? []), ...state.presets];
        const action = s.options.getSubcommand();
        if (action === "manage")
          return (
            items.map((x) => x.name + " · " + x.id).join("\n") ||
            "候補がありません。"
          );
        if (action !== "select" && action !== "reset") throw Error();
        const id =
          action === "select" ? required(s.options.getString("id")) : undefined;
        if (name === "model")
          workspace.edit(
            userId,
            {
              revision: state.revision,
              kind: "pin",
              remove: !id,
              settings: id ? { model: id } : {},
            },
            [],
          );
        else {
          const settings = state.defaults;
          if (id) settings.preset = id;
          else delete settings.preset;
          workspace.edit(
            userId,
            { revision: state.revision, kind: "defaults", settings },
            [],
          );
        }
        return "設定を更新しました。";
      });
    }
  }
  if (options.usage)
    add(
      new SlashCommandBuilder().setName("usage").setDescription("利用状況"),
      async (s) => options.usage!(s),
    );
  const excerpts = options.excerpts;
  if (options.memory || excerpts) {
    const b = new SlashCommandBuilder()
      .setName("memory")
      .setDescription("記憶");
    if (options.memory)
      b.addSubcommand((sub) =>
        sub.setName("manage").setDescription("記憶の管理"),
      );
    if (excerpts) {
      b.addSubcommand((sub) =>
        sub
          .setName("optin")
          .setDescription("全サーバーで自分の発言の自動記憶を許可"),
      )
        .addSubcommand((sub) =>
          sub
            .setName("optout")
            .setDescription("全サーバーで自動記憶の保存と参照を停止"),
        )
        .addSubcommand((sub) =>
          sub.setName("status").setDescription("自動記憶の設定と保存件数"),
        )
        .addSubcommand((sub) =>
          sub
            .setName("forgetme")
            .setDescription("全サーバーの自分の自動記憶を消去して停止")
            .addBooleanOption((o) =>
              o
                .setName("confirm")
                .setRequired(true)
                .setDescription("すべての自動記憶を削除する"),
            ),
        );
    }
    add(b, async (s) => {
      if (!excerpts) return options.memory!(s);
      const id = s.user.id;
      switch (s.options.getSubcommand()) {
        case "manage":
          return options.memory!(s);
        case "optin":
          excerpts.setEnabled(id, true);
          break;
        case "optout":
          excerpts.setEnabled(id, false);
          break;
        case "forgetme":
          if (s.options.getBoolean("confirm") !== true)
            return "削除を取り消しました。";
          excerpts.forget(id);
          break;
        case "status":
          break;
        default:
          throw Error();
      }
      return (
        "自動記憶（全サーバー） · " +
        (excerpts.enabled(id) ? "有効" : "無効") +
        " · " +
        excerpts.list(id).length +
        " 件"
      );
    });
  }
  return { definitions, commands };
}

/** Canonical Discord-only IDs. This does not grant access. */
export function discordScopes(source: import("./index.js").Source) {
  const user = "user" in source ? source.user.id : source.author.id;
  const id = (...parts: string[]) => JSON.stringify(["discord", ...parts]);
  const personal = { discord: id("user", user) };
  if (!source.guildId) return personal;
  const thread = source.channel?.isThread() ? source.channel : undefined;
  const channel = thread ? thread.parentId : source.channelId;
  return {
    ...personal,
    server: id("server", source.guildId),
    ...(channel && { channel: id("channel", source.guildId, channel) }),
    ...(thread && { thread: id("thread", source.guildId, source.channelId) }),
  };
}
