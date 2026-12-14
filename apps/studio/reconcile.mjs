// Local operator only. Use the writer lease; never reopen a live DB via a
// separate descriptor to inspect or repair it.
import { join } from "node:path";
import { openStore } from "@hargeness/storage-sqlite";
import { checkState, requireThat } from "./service.mjs";
import { lstatSync } from "node:fs";

const [id, op, outcome, proof] = process.argv.slice(2);
const state = process.env.HARGENESS_STATE;
checkState(state);
requireThat(id && /^[\w-]{1,64}$/.test(id));
const owner = { scope: id, principal: "owner", audience: "self" };
const path = join(state, id, "runs.sqlite");
requireThat(lstatSync(path).isFile());
const db = openStore({
  owner,
  path,
  namespace: "studio-v1",
  monthlyTokens: 1,
  runTokens: 1,
});
try {
  if (op) {
    requireThat(
      db.unresolved(owner).includes(op) &&
        ["applied", "no-effect"].includes(outcome) &&
        proof?.trim() &&
        proof.length <= 2048,
    );
    await db.journal.resolve(
      op,
      owner.principal,
      proof,
      outcome === "applied"
        ? { kind: "ok", value: {}, receipt: proof }
        : { kind: "failed", code: "verified", noEffectProof: proof },
    );
  }
  console.log(
    JSON.stringify({
      unresolved: db.unresolved(owner),
      details: db.operationDetails(owner),
    }),
  );
} finally {
  await db.close();
}
