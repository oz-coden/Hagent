// The host owns login, command registration, permissions and the SQLite connection.
import { accountLinks } from "@hagent/identity";
import { workspace, instructions, compose } from "@hagent/instructions";
import { webAdmin, serveWeb } from "@hagent/interface-web";
import { session } from "@hagent/interface-cli";
import {
  createDiscordInterface,
  managementCommands,
  discordScopes,
} from "@hagent/interface-discord";
import { userLimits } from "@hagent/accounting";

export async function linked({
  accounts,
  db,
  ledger,
  client,
  provider,
  model,
  authorizeTarget,
  targets,
}) {
  const shared = workspace({
    store: db.table("workspace"),
    catalog: () => ({ models: [{ id: model, name: model }], tools: [] }),
  });
  const allowed = (id, key) => accounts.allowed(id, key);
  const links = accountLinks(accounts, "discord", (id) =>
    allowed(id, "discord.link"),
  );
  function profile(external) {
    const userId = accounts.resolve("discord", external)?.id;
    if (!userId || !allowed(userId, "discord.use")) return;
    return {
      userId,
      workspace: shared,
      authorize: (id) =>
        accounts.resolve("discord", external)?.id === id &&
        allowed(id, "discord.use"),
    };
  }
  const records = db.table("discord-notes");
  async function open(userId, target, operation) {
    if (
      !allowed(userId, "discord.use") ||
      !authorizeTarget ||
      (await authorizeTarget(userId, target, operation)) !== true
    )
      return;
    return instructions(target, records);
  }
  function agent({ userId, accountId }) {
    const actor = accountId ?? userId;
    return {
      model,
      provider: ledger.wrap(provider, () => ({
        limits: userLimits({ userId: actor, allowance: accounts.allowance }),
      })),
    };
  }
  const controls = managementCommands({
    links,
    profile: (s) => profile(s.user.id),
    usage(s) {
      const p = profile(s.user.id);
      if (!p) throw Error();
      return "要求回数 " + ledger.totalsForUsers([p.userId]).calls;
    },
    async instructions(s, target, operation) {
      const p = profile(s.user.id);
      if (!p) return;
      if (target === "personal") return shared.personal(p.userId);
      const scope = discordScopes(s)[target];
      if (scope) return open(p.userId, scope, operation);
    },
  });
  const web = await serveWeb({
    auth: webAdmin(accounts, {
      canUse: (id) => allowed(id, "web.use"),
      permissions: ["discord.link", "discord.use", "cli.use"],
      ledger,
    }),
    workspace: shared,
    store: db.table("conversations"),
    discord: { links, targets: targets ?? (async () => []), open },
    agent,
  });
  const discord = createDiscordInterface({
    client,
    agent,
    commands: controls.commands,
    history: false,
    dm: true,
    async profile(ctx) {
      // Avoid injecting personal instructions into public replies.
      if (ctx.source.guildId && !ctx.ephemeral) return;
      const p = profile(ctx.userId);
      if (!p) return;
      const scopes = discordScopes(ctx.source),
        groups = [];
      for (const key of ["server", "channel", "thread", "discord"]) {
        if (!scopes[key]) continue;
        const view = await open(p.userId, scopes[key], "list");
        if (view) groups.push(view.list());
      }
      return { ...p, extra: compose({ groups }) };
    },
  });
  return {
    web,
    discord,
    definitions: controls.definitions,
    cli(token) {
      const userId = accounts.session(token)?.id;
      if (!userId) throw Error("Login required");
      return session({
        agent,
        profile: {
          workspace: shared,
          userId,
          authorize: (id) =>
            accounts.session(token)?.id === id && allowed(id, "cli.use"),
        },
      });
    },
    async close() {
      links.close();
      await Promise.all([discord.close(), web.close()]);
    },
  };
}
