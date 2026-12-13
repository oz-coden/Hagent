import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openStore } from "@hargeness/storage-sqlite";
import { createAgent } from "hargeness";

const owner = { scope: "one", principal: "local", audience: "self" };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  const options = {
    owner,
    path: join(dir, "state.sqlite"),
    monthlyTokens: 1000,
    runTokens: 700,
  };
  let store = openStore(options);
  t.after(async () => {
    await store?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    get db() {
      return store;
    },
    async release() {
      await store.close();
      store = undefined;
    },
    async restart() {
      await store?.close();
      store = openStore(options);
    },
    options,
  };
}
async function begin(db, id) {
  await db.admission.admit(owner, id, false, "fp", id);
  await db.records.append({ type: "started", run: id, seq: 1 });
}
const claim = (id) => ({
  key: id,
  run: id,
  family: "family",
  resource: "copy",
  fingerprint: "fp",
  planDigest: "plan",
  intent: id,
});
const attempt = (id, run = "a") => ({
  id,
  run,
  identity: owner,
  inputBytes: 40,
  maxOutput: 72,
  messageCount: 1,
});
test("a rejected duplicate open preserves the live writer's interprocess lock", async (t) => {
  const s = fixture(t);
  await begin(s.db, "a");
  const claimA = await s.db.journal.claim(claim("a"));
  await s.db.journal.start(claimA.ticket);
  await s.db.accounting.reserve(attempt("reserved"));
  const probe = () =>
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { openStore } from "@hargeness/storage-sqlite";
    const options = JSON.parse(process.argv[1]);
    try {
      const store = openStore(options);
      console.log((await store.lookup(options.owner, "a")).status);
      await store.close();
    } catch (e) {
      if (e.errcode !== 5) throw e; // SQLITE_BUSY
      console.log("locked");
    }
  `,
        JSON.stringify(s.options),
      ],
      { encoding: "utf8" },
    ).trim();
  assert.equal(probe(), "locked");
  assert.throws(() => openStore(s.options), { errcode: 5 });
  assert.equal(probe(), "locked");
  assert.equal((await s.db.lookup(owner, "a")).status, "running");
  assert.equal((await s.db.report(owner)).held, 400);
  await s.db.journal.finish(
    claimA.ticket,
    { kind: "ok", value: {}, receipt: "done" },
    false,
  );
  await s.release();
  assert.equal(probe(), "interrupted");
  await s.restart();
  assert.equal((await s.db.report(owner)).held, 0);
});
test("durable admission, ownership, restart and fenced reconciliation", async (t) => {
  const s = fixture(t);
  await begin(s.db, "a");
  await assert.rejects(s.db.admission.admit(owner, "a", false, "fp", "b"));
  await assert.rejects(s.db.lookup({ ...owner, scope: "other" }, "a"));
  assert.throws(() => openStore(s.options));
  const first = await s.db.journal.claim(claim("a"));
  assert.equal(first.kind, "owner");
  assert.equal(
    await s.db.journal.start({ ...first.ticket, fence: "stale" }),
    "rejected",
  );
  await s.db.journal.start(first.ticket);
  await s.restart();
  const row = await s.db.lookup(owner, "a");
  assert.equal(row.status, "pending");
  assert.deepEqual(row.operations, ["a"]);
  await assert.rejects(
    s.db.journal.finish(
      first.ticket,
      { kind: "ok", receipt: "x", value: {} },
      false,
    ),
  );
  await begin(s.db, "b");
  assert.equal((await s.db.journal.claim(claim("b"))).kind, "blocked");
  await s.db.journal.resolve("a", owner.principal, "inspected", {
    kind: "failed",
    code: "stopped",
    noEffectProof: "absent",
  });
  assert.equal((await s.db.journal.claim(claim("b"))).kind, "owner");
  await s.restart();
  assert.equal((await s.db.lookup(owner, "b")).status, "interrupted");
  await assert.rejects(s.db.patch(owner, "a"));
});
test("per-run and monthly reservations, partial evidence and interruption", async (t) => {
  const s = fixture(t);
  await begin(s.db, "a");
  await s.db.accounting.reserve(attempt("1"));
  await assert.rejects(s.db.accounting.reserve(attempt("2")));
  await s.db.accounting.submit("1");
  const partial = { charge: "reported", usage: { input: 12, output: null } };
  await s.db.accounting.observe("1", partial);
  await s.db.accounting.finish("1", partial);
  const report = await s.db.report(owner);
  assert.equal(report.held, 388);
  assert.equal(report.remaining, 600);
  assert.equal(report.pending, 1);
  await begin(s.db, "b");
  await s.db.accounting.reserve(attempt("3", "b"));
  await begin(s.db, "c");
  await assert.rejects(s.db.accounting.reserve(attempt("4", "c")));
  await s.restart();
  assert.equal((await s.db.report(owner)).remaining, 600);
  await begin(s.db, "d");
  await s.db.accounting.reserve(attempt("5", "d"));
  await s.db.accounting.submit("5");
  await s.restart();
  assert.equal((await s.db.report(owner)).remaining, 200);
});
test("rejected budget makes no provider request", async (t) => {
  const s = fixture(t);
  let sends = 0;
  const agent = createAgent({
    provider: {
      id: "fixture",
      features: () => ({
        inputs: ["text"],
        tools: false,
        multiple: false,
        stream: false,
        choice: ["none"],
        retention: [],
        options: [],
        continuation: "replay",
      }),
      request: async () => {
        sends++;
        throw Error();
      },
    },
    model: "local",
    admission: s.db.admission,
    records: s.db.records,
    accounting: s.db.accounting,
  });
  const h = agent.run({ identity: owner, intent: "check", input: "query" });
  assert.equal(await h.admitted, true);
  assert.equal((await h.result).kind, "failed");
  assert.equal((await h.result).code, "reservation");
  assert.equal(sends, 0);
  const duplicate = agent.run({
    identity: owner,
    intent: "check",
    input: "query",
  });
  assert.equal(await duplicate.admitted, false);
  await agent.close();
  await s.restart();
  assert.equal((await s.db.lookup(owner, "check")).code, "reservation");
});

test("restart during settlement never publishes an incomplete result", async (t) => {
  const s = fixture(t);
  await begin(s.db, "a");
  await s.db.records.append({ type: "settling", run: "a", seq: 2 });
  await s.restart();
  const row = await s.db.lookup(owner, "a");
  assert.equal(row.status, "pending");
  assert.equal(row.code, "archive");
  assert.equal(row.patchAvailable, false);
  await assert.rejects(s.db.patch(owner, "a"));
});

test("settlement closes admission to new effects and fences a delayed archive", async (t) => {
  const s = fixture(t);
  await begin(s.db, "a");
  const c = await s.db.journal.claim(claim("a"));
  await s.db.records.append({ type: "settling", run: "a", seq: 2 });
  assert.equal(await s.db.journal.start(c.ticket), "rejected");
  await assert.rejects(s.db.accounting.reserve(attempt("late")));
  const result = { kind: "done", run: "a", text: "answer" };
  const event = { type: "terminal", run: "a", seq: 3, status: "done" };
  const who = { ...owner, intent: "a" };
  const signal = new AbortController().signal;
  await assert.rejects(
    s.db.archive({ ...who, intent: "other" }, result, "patch", event, signal),
  );
  assert.equal(s.db.reconcile(event, result, who), "pending");
  assert.equal(s.db.reconcile(event, result, who), "pending");
  await assert.rejects(s.db.archive(who, result, "patch", event, signal));
  await assert.rejects(s.db.patch(owner, "a"));
  await s.restart();
  const row = await s.db.lookup(owner, "a");
  assert.equal(row.status, "pending");
  assert.equal(row.code, "archive");
  assert.equal(row.text, "");
});
