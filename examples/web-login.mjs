// Local, synthetic provider. No network API, file tools or self-registration.
import { identity } from "@hagent/identity";
import { sqlite } from "@hagent/storage-sqlite";
import { serveWeb, webAdmin } from "@hagent/interface-web";
import { accounting, userLimits } from "@hagent/accounting";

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
  auth: webAdmin(accounts, {
    canUse: (id) => accounts.allowed(id, "web.use"),
    ledger,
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
  agent({ userId }) {
    return {
      model: "local-echo",
      provider: ledger.wrap(provider, () => ({
        limits: userLimits({ userId, allowance: accounts.allowance }),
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
