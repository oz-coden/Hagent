// Local, synthetic provider. No network API, file tools or self-registration.
import { identity } from "@hagent/identity";
import { sqlite } from "@hagent/storage-sqlite";
import { serveWeb, webAdmin, webHistory } from "@hagent/interface-web";
import { accounting, userLimits, usageReport } from "@hagent/accounting";

const pepper = Buffer.from(process.env.HAGENT_PEPPER ?? "", "hex");
if (pepper.length !== 32) throw Error("Supply HAGENT_PEPPER as 64 hex digits");
const db = sqlite(process.env.HAGENT_DB ?? "web-login.sqlite");
const accounts = identity({ pepper, store: db.table("identity") });
if (!accounts.owner) {
  const password = process.env.HAGENT_OWNER_PASSWORD;
  if (!password) throw Error("Set HAGENT_OWNER_PASSWORD on first start");
  await accounts.setup("owner", password);
}
const ledger = accounting(db.table("usage"));
const usage = {
  report: usageReport(ledger, {
    timezone: "UTC",
    pointUnit: "デモポイント",
    limits: (user) => {
      const maximum = accounts.allowance(user, "calls"),
        cap = accounts.allowance(user, "points"),
        used = ledger.pointTotalsForUsers([user]).points;
      return [
        ...(typeof maximum === "number"
          ? [
              {
                metric: "calls",
                used: ledger.totalsForUsers([user]).calls,
                maximum,
                period: "累計",
              },
            ]
          : []),
        ...(typeof cap === "number" && used !== undefined
          ? [{ metric: "points", used, maximum: cap, period: "累計" }]
          : []),
      ];
    },
  }),
  disclosure: (_actor, mode) => ({
    fields: ["calls", "points", "limits"],
    axes:
      mode === "admin"
        ? ["model", "provider", "interfaceId", "purpose", "trigger"]
        : ["model", "trigger"],
  }),
};
const provider = {
  capabilities: { streaming: false, tools: false },
  async generate({ messages, model }) {
    return {
      text:
        "受信しました。" +
        (model === "local-uppercase"
          ? messages.at(-1).text.toUpperCase()
          : messages.at(-1).text),
    };
  },
};
const host = await serveWeb({
  port: 8787,
  usage,
  sharing: {
    limit: 25,
    characters: 240,
    store: db.table("sharing"),
    context: (_owner, _from, groups) => webHistory(groups),
  },
  auth: webAdmin(accounts, {
    canUse: (id) => accounts.allowed(id, "web.use"),
    ledger,
    reports: usage,
    allowances: ["points"],
  }),
  store: db.table("conversations"),
  workspace: {
    store: db.table("workspace"),
    catalog: () => ({
      models: [
        { id: "local-echo", name: "Echo" },
        { id: "local-uppercase", name: "Uppercase" },
      ],
      tools: [],
    }),
  },
  agent({ userId, side }) {
    return {
      model: "local-echo",
      provider: ledger.wrap(provider, () => ({
        limits: userLimits({
          userId,
          pointsKey: "points",
          allowance: accounts.allowance,
        }),
        tags: {
          interfaceId: "web",
          provider: "local",
          purpose: "reply",
          trigger: side ? "side" : "manual",
        },
        points: () => 1,
      })),
    };
  },
});
console.log(host.url);
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await host.close();
  db.close();
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
