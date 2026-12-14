import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { openStore } from "@hargeness/storage-sqlite";
import { openProject } from "../apps/studio/service.mjs";
import { exercise } from "../apps/studio/exercise.mjs";
import { fixture, submission } from "./studio-fixture.mjs";
import { call, calls, ok } from "./fixture.mjs";

const hash = (s) => createHash("sha256").update(s).digest("hex");
const edit = (action, path, text = "", old) => [
  "edit",
  {
    action,
    path,
    text,
    expected: old === undefined ? "" : hash(old),
    find: "",
  },
];
const git = (action, value) => ["git", { action, value }];

async function settle(h, r) {
  const id = await h.submit(r);
  for (let i = 0; i < 400; i++) {
    const v = await h.snapshot(r);
    if (!v.active) {
      assert.deepEqual(await h.submit(r), id);
      return { ...v, detail: await h.detail(r) };
    }
    await wait(10);
  }
  assert.fail("run still active");
}
function sandbox(t) {
  const f = fixture();
  let host, steps, seen;
  const thread = submission("turn").thread;
  const synthetic = {
    ...exercise,
    async request(q) {
      const m = q.messages.at(-1);
      if (m.role === "tool")
        seen.push({ status: m.status, body: JSON.parse(m.body) });
      if (!steps.length) return ok;
      const [name, input] = steps.shift();
      const step = seen.length + 1;
      return calls(
        call(
          "c" + step,
          name,
          JSON.stringify(name === "git" ? { ...input, step } : input),
        ),
      );
    },
  };
  t.after(async () => {
    await host?.close();
    await f.clean();
  });
  return {
    f,
    async restart() {
      await host.close();
      // Open all projects, including the sibling, through the server entry point.
      await f.start();
      await f.stop();
      host = undefined;
    },
    async run(...items) {
      host ??= await openProject(f.p, f.state, { synthetic });
      steps = items;
      seen = [];
      const req = submission("test", thread);
      const v = await settle(host, req);
      assert.equal(v.detail.status, "done");
      assert.equal(v.blocked, false);
      const patch = v.detail.patchAvailable
        ? (await host.detail(req, true)).patch
        : "";
      if (patch)
        execFileSync("git", ["apply", "--check", "-"], {
          cwd: f.p.root,
          input: patch,
        });
      return { ...v, seen, patch };
    },
  };
}
test("Studio reopens both file/directory transitions before commit and preserves later edits", async (t) => {
  const s = sandbox(t),
    file = "sum.mjs",
    child = file + "/lib/a.txt";
  const original = readFileSync(join(s.f.p.root, file), "utf8");
  let v = await s.run(
    edit("delete", file, "", original),
    edit("create", child, "one"),
    ["inspect_project", { view: "files", offset: 0 }],
  );
  const names = JSON.parse(v.seen.at(-1).body.output);
  assert.ok(names.includes(child) && !names.includes(file));
  assert.match(v.patch, /lib\/a.txt/);
  await s.restart();
  v = await s.run(
    edit("write", child, "two", "one"),
    git("commit", "directory"),
  );
  assert.equal(v.detail.completedOps, 2);
  assert.equal(v.git.changes, "");
  v = await s.run(
    edit("delete", child, "", "two"),
    edit("create", file, "restored"),
  );
  assert.equal(v.detail.completedOps, 2);
  await s.restart();
  v = await s.run(
    edit("write", file, "final", "restored"),
    git("commit", "file"),
  );
  assert.match(v.patch, /\+final/);
  assert.equal(v.git.changes, "");
  assert.equal(readFileSync(join(s.f.p.root, file), "utf8"), original);
  v = await s.run(
    edit("create", "tmp/old", "x"),
    edit("move", "tmp/old", "elsewhere", "x"),
    edit("move", "elsewhere", "tmp", "x"),
  );
  assert.equal(v.detail.completedOps, 3);
  await s.restart();
});
test("Studio re-plans distinct edits after undo without replaying submissions or stale writes", async (t) => {
  const s = sandbox(t),
    path = "sum.mjs",
    a = readFileSync(join(s.f.p.root, path), "utf8");
  const b = edit("write", path, "B", a),
    add = edit("create", "new", "content");
  const v = await s.run(
    b,
    edit("write", path, a, "B"),
    b,
    b,
    add,
    edit("delete", "new", "", "content"),
    add,
    ["read", { path, offset: 0 }],
  );
  assert.deepEqual(
    v.seen.map((m) => m.status),
    ["ok", "ok", "ok", "unstarted", "ok", "ok", "ok", "ok"],
  );
  assert.equal(v.detail.completedOps, 6);
  assert.equal(v.detail.commands.length, 6);
  assert.equal(JSON.parse(v.seen.at(-1).body.output).digest, hash("B"));
  assert.equal(v.seen[2].body.output, hash("B"));
  assert.match(v.patch, /\+B/);
  assert.match(v.patch, /\+content/);
  await s.restart();
  assert.equal(
    readFileSync(join(s.f.state, "sample/checkout/new"), "utf8"),
    "content",
  );
});
test("Studio dirty switch has a recorded refusal and no unknown effect", async (t) => {
  const s = sandbox(t);
  const refused = await s.run(
    git("branch", "work/a"),
    git("branch", "work/b"),
    edit("create", "x", "b"),
    git("switch", "work/a"),
  );
  const result = refused.seen.at(-1);
  assert.equal(result.status, "failed");
  assert.equal(result.body.exit, 1);
  assert.equal(JSON.parse(result.body.output).branch, "work/b");
  assert.deepEqual(refused.detail.commands.at(-1), result.body);
  assert.equal(refused.detail.completedOps, 3);
  assert.equal(refused.detail.otherOps, 1);
  assert.equal(refused.git.branch, "work/b");
  const switched = await s.run(git("commit", "save"), git("switch", "work/a"));
  assert.equal(switched.git.branch, "work/a");
  assert.equal(switched.detail.commands.at(-1).exit, 0);
  assert.equal(switched.patch, "");
});
test("Studio fixes a single UTC month for both quotas and rolls back a rejected hold", async (t) => {
  const { f } = sandbox(t);
  const owner = { scope: "s", principal: "p", audience: "a" };
  const db = openStore({
    owner,
    path: join(f.state, "budget.sqlite"),
    monthlyTokens: 2000,
    runTokens: 2000,
    prices: {
      monthlyMicros: 1175,
      runMicros: 1000,
      rates: [{ provider: "p", model: "m", inputPerK: 1000, outputPerK: 2000 }],
    },
  });
  const RealDate = Date;
  let reads = 0,
    cut = Infinity;
  globalThis.Date = class extends RealDate {
    constructor() {
      super(
        ++reads <= cut ? "2026-11-30T23:59:59.999Z" : "2026-12-01T00:00:00Z",
      );
    }
  };
  try {
    for (const run of ["a", "b", "c"]) {
      await db.admission.admit(owner, run, false, "fp", run);
      await db.records.append({ run, seq: 1, type: "started" });
    }
    const reserve = (id, inputBytes = 100) =>
      db.accounting.reserve({
        id,
        run: id,
        identity: owner,
        provider: "p",
        model: "m",
        inputBytes,
        messageCount: 1,
        maxOutput: 100,
      });
    await reserve("a");
    for (const boundary of [1, 2, Infinity]) {
      reads = 0;
      cut = boundary;
      await assert.rejects(reserve("b"));
      assert.equal(reads, 1);
      cut = Infinity;
      assert.equal((await db.report(owner)).attempts, 1);
      assert.equal(db.spending(owner).reserved, 588);
    }
    await reserve("b", 99);
    assert.equal(db.spending(owner).remaining, 0);
    cut = 0;
    await reserve("c");
    assert.equal(db.spending(owner).reserved, 588);
    assert.equal((await db.report(owner)).held, 488);
  } finally {
    globalThis.Date = RealDate;
    await db.close();
  }
});
test("Responses continues a long serial tool batch within the run and fences expired continuations", async (t) => {
  const now = Date.now;
  for (const seconds of [599, 601, 7201, 86401]) {
    const { f } = sandbox(t);
    f.p.runSeconds = 86400;
    f.p.seconds = 7200;
    f.p.exportToOpenAI = true;
    Object.assign(f.p.models[0], { api: "responses", model: "gpt-4.1" });
    const requests = [];
    const fetchMock = t.mock.method(globalThis, "fetch", async (_url, opt) => {
      const body = JSON.parse(opt.body);
      requests.push(body);
      const output =
        requests.length === 1
          ? ["one", "two"].map((name) => ({
              type: "function_call",
              id: "it-" + name,
              call_id: name,
              name: "edit",
              arguments: JSON.stringify(edit("create", name, name)[1]),
              status: "completed",
            }))
          : [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "done" }],
              },
            ];
      const event = {
        type: "response.completed",
        response: {
          id: "r" + requests.length,
          model: body.model,
          status: "completed",
          usage: { input_tokens: 3, output_tokens: 2 },
          output,
        },
      };
      return new Response("data: " + JSON.stringify(event) + "\r\n\r\n");
    });
    const h = await openProject(f.p, f.state, { credentials: "offline" });
    Date.now = () =>
      now() +
      (existsSync(join(f.state, "sample/checkout/two")) ? seconds * 1000 : 0);
    try {
      const v = await settle(h, submission("batch"));
      assert.equal(v.detail.completedOps, 2);
      assert.ok(requests.every((q) => q.store === false));
      if (seconds < 86400) {
        assert.equal(v.detail.status, "done");
        assert.equal(requests.length, 2);
        assert.deepEqual(
          requests[1].input
            .filter((x) => x.type === "function_call_output")
            .map((x) => x.call_id),
          ["one", "two"],
        );
        assert.equal(v.detail.patchAvailable, true);
      } else {
        assert.equal(v.detail.code, "expired");
        assert.equal(requests.length, 1);
        assert.equal(v.detail.patchAvailable, false);
      }
    } finally {
      Date.now = now;
      fetchMock.mock.restore();
      await h.close();
    }
  }
});
test("Studio reports an unacknowledged operation before restart, across recovery and after resolution", async (t) => {
  const { f } = sandbox(t);
  let h = await openProject(f.p, f.state);
  await h.close();
  const db = new DatabaseSync(join(f.state, "sample/runs.sqlite"));
  // Exercise an existing pre-label database too.
  db.exec(
    "ALTER TABLE ops DROP COLUMN label; ALTER TABLE ops DROP COLUMN startedMs; CREATE TRIGGER loss BEFORE UPDATE OF state ON ops WHEN OLD.state='started' AND NEW.state='ok' BEGIN SELECT RAISE(ABORT,'lost'); END",
  );
  db.close();
  h = await openProject(f.p, f.state);
  const r = submission("/prepare");
  let row;
  try {
    const v = await settle(h, r);
    assert.equal(v.blocked, true);
    assert.equal(v.git.branch, "work/empty");
    assert.equal(v.detail.status, "pending");
    row = v.detail.operationDetails[0];
    assert.deepEqual(v.detail.operations, [row.id]);
    assert.equal(row.label, "git branch work/empty");
    assert.equal(row.state, "started");
    assert.ok(row.startedMs > 0);
    await assert.rejects(h.submit(submission("/status")), { status: 409 });
  } finally {
    await h.close();
  }
  const cli = (...args) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ["apps/studio/reconcile.mjs", "sample", ...args],
        {
          env: { PATH: process.env.PATH, HARGENESS_STATE: f.state },
          encoding: "utf8",
        },
      ),
    );
  assert.deepEqual(cli().details, [{ ...row, state: "unknown" }]);
  assert.deepEqual(
    cli(row.id, "applied", "verified fixture branch").unresolved,
    [],
  );
  h = await openProject(f.p, f.state);
  try {
    assert.equal((await h.submit(r)).run, row.run);
    assert.equal((await h.detail(r)).status, "pending");
    assert.equal(
      (await settle(h, submission("/status"))).detail.status,
      "done",
    );
  } finally {
    await h.close();
  }
});
test("Decreasing generation usage cannot settle a smaller charge", async (t) => {
  const { f } = sandbox(t);
  const evidence = (input, output) => ({
    generation: "same",
    charge: "reported",
    usage: { input, output, cached: null, reasoning: null, cost: null },
  });
  const h = await openProject(f.p, f.state, {
    synthetic: {
      ...exercise,
      async request(_, io) {
        await io.observe(evidence(100, 60));
        return { ...ok, evidence: evidence(10, 1) };
      },
    },
  });
  try {
    const v = await settle(h, submission("usage"));
    assert.equal(v.detail.status, "pending");
    assert.equal(v.usage.pending, 1);
    assert.equal(v.usage.input, 100);
    assert.equal(v.usage.output, 60);
    assert.ok(v.money.reserved > 0);
    assert.equal(v.money.spent, 0);
  } finally {
    await h.close();
  }
});
