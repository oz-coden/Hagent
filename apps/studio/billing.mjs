// Operator-only, with the same exclusive database lease as Studio.
import { join } from "node:path";
import { lstatSync, readFileSync } from "node:fs";
import { openStore } from "@hargeness/storage-sqlite";
import { generationUsage } from "@hargeness/provider-openrouter";
import { checkState, requireThat } from "./service.mjs";

async function main() {
  const [id, action = "pending", ...args] = process.argv.slice(2);
  const state = process.env.HARGENESS_STATE;
  checkState(state);
  requireThat(id && /^[\w-]{1,64}$/.test(id));
  const dir = join(state, id);
  checkState(dir);
  const path = join(dir, "runs.sqlite");
  requireThat(lstatSync(path).isFile());
  const owner = { scope: id, principal: "owner", audience: "self" };
  const db = openStore({
    path,
    owner,
    namespace: "studio-v1",
    monthlyTokens: 1,
    runTokens: 1,
  });
  try {
    const [target, op, reason, amount] = args;
    const list = (pending = false, before = Number.MAX_SAFE_INTEGER) =>
      db.ledger.report(owner, { pending, before, limit: 100 });
    function find() {
      let page = list(true);
      while (page.length) {
        const match = page.find((r) => r.id === target);
        if (match) return match;
        page = list(true, page.at(-1).cursor);
      }
      throw Error("Pending attempt missing");
    }
    if (action === "pending" || action === "report") {
      requireThat(args.length <= 1);
      console.log(
        JSON.stringify(
          {
            attempts: list(
              action === "pending",
              target === undefined ? undefined : Number(target),
            ),
            services: db.services.pending(owner),
          },
          null,
          2,
        ),
      );
      return;
    }
    if (action === "adjust") {
      requireThat(args.length === 4 && /^\d+$/.test(amount));
      db.ledger.adjust(owner, target, op, reason, Number(amount));
    } else if (action === "resolve-service") {
      requireThat(args.length === 3 && /^\d+$/.test(op));
      db.services.resolve(owner, target, Number(op), reason);
    } else if (action === "lookup-openrouter") {
      const row = find();
      requireThat(
        args.length === 1 &&
          row.service === "openrouter" &&
          row.generation &&
          process.env.OPENROUTER_API_KEY,
      );
      const e = await generationUsage(
        process.env.OPENROUTER_API_KEY,
        row.generation,
        AbortSignal.timeout(15000),
      );
      db.ledger.reconcile(owner, target, e);
    } else if (action === "confirm") {
      requireThat(args.length === 1);
      db.ledger.reconcile(owner, target, JSON.parse(readFileSync(0, "utf8")));
    } else throw Error("Unknown operation");
    console.log(JSON.stringify({ id: target, action, recorded: true }));
  } finally {
    await db.close();
  }
}
main().catch(() => {
  console.error(
    "Billing operation unavailable. Check the stopped project, arguments and settlement evidence.",
  );
  process.exitCode = 1;
});
