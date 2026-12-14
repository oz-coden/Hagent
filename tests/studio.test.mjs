import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { openStore } from "@hargeness/storage-sqlite";
import { project } from "@hargeness/tool-workspace";
import { openProject, context } from "../apps/studio/service.mjs";
import { fixture, submission } from "./studio-fixture.mjs";
import { exercise } from "../apps/studio/exercise.mjs";

const owner = { scope: "sample", principal: "owner", audience: "self" };
const sandbox = (t) => {
  const f = fixture();
  t.after(() => f.clean());
  return f;
};
async function settle(host, request) {
  await host.submit(request);
  for (let i = 0; i < 300; i++) {
    const result = await host.snapshot(request);
    if (!result.active) return result;
    await wait(10);
  }
  throw Error("run still active");
}
test("Studio admits one project turn, deduplicates retries and restores bounded context", async (t) => {
  const f = sandbox(t);
  const host = await openProject(f.p, f.state);
  t.after(() => host.close());
  const a = submission("/wait");
  const first = await host.submit(a);
  assert.deepEqual(await host.submit(a), first);
  await assert.rejects(host.submit({ ...a, prompt: "different" }));
  await assert.rejects(host.submit(submission("other")));
  await assert.rejects(host.detail({ ...a, thread: randomUUID() }));
  host.cancel(a);
  const stopped = await settle(host, a);
  assert.equal(stopped.turns[0].status, "cancelled");
  assert.equal(stopped.turns[0].text, "");
  assert.equal(stopped.turns[0].patchAvailable, false);
  const b = submission("hello", a.thread);
  const current = await settle(host, b);
  assert.equal(current.turns[0].status, "done");
  const next = await settle(host, {
    ...submission("/recall", a.thread),
    contextTurns: 0,
  });
  assert.match(next.turns[0].text, /なし/);
  assert.equal(context(next.turns, 6).length, 4);
  assert.deepEqual(
    context([{ status: "done", prompt: "x", text: "x".repeat(48000) }], 1),
    [],
  );
  const page = await host.snapshot({ ...a, before: next.turns[0].cursor });
  assert.equal(page.turns.length, 2);
  assert.deepEqual(await host.submit(a), first);
});
test("Missing receipt holds funds across restart and a different route cannot renew the monthly budget", async (t) => {
  const f = sandbox(t);
  const prices = {
    monthlyMicros: 1000,
    runMicros: 1000,
    rates: [
      { provider: "test", model: "a", inputPerK: 1000, outputPerK: 2000 },
      { provider: "test", model: "b", inputPerK: 1000, outputPerK: 3000 },
    ],
  };
  const options = {
    path: join(f.state, "money.sqlite"),
    owner,
    prices,
    monthlyTokens: 50000,
    runTokens: 5000,
  };
  let db = openStore(options);
  t.after(() => db.close());
  async function start(run) {
    await db.admission.admit(owner, run, false, "fp", run);
    await db.records.append({ run, seq: 1, type: "started" });
  }
  const attempt = (run, model) => ({
    identity: owner,
    run,
    id: run,
    model,
    provider: "test",
    inputBytes: 100,
    messageCount: 1,
    maxOutput: 100,
  });
  await start("a");
  await db.accounting.reserve(attempt("a", "a"));
  await db.accounting.submit("a");
  await db.accounting.observe("a", {
    charge: "possible",
    usage: { input: 10, output: null },
  });
  await start("unused");
  await db.accounting.reserve({
    ...attempt("unused", "a"),
    inputBytes: 0,
    maxOutput: 1,
  });
  await db.close();
  db = openStore(options);
  assert.deepEqual(db.spending(owner), {
    limit: 1000,
    spent: 0,
    reserved: 588,
    remaining: 412,
  });
  await start("b");
  await assert.rejects(db.accounting.reserve(attempt("b", "b")));
  await assert.rejects(db.accounting.reserve(attempt("b", "unknown")));
  assert.equal((await db.report(owner)).attempts, 2);
  assert.throws(() => db.spending({ ...owner, scope: "different" }));
});
test("A denied monetary reservation sends nothing and keeps the attempted prompt", async (t) => {
  const f = sandbox(t);
  let sent = 0;
  const host = await openProject({ ...f.p, runMicros: 1 }, f.state, {
    synthetic: {
      ...exercise,
      request() {
        sent++;
        throw Error();
      },
    },
  });
  t.after(() => host.close());
  const r = await settle(host, submission("/prepare"));
  assert.equal(sent, 0);
  assert.equal(r.turns[0].code, "reservation");
  assert.equal(r.turns[0].prompt, "/prepare");
  assert.equal(r.money.reserved, 0);
  assert.equal(r.git.branch, "main");
});
test("Studio history, preview, retrieval and restart agree when neither terminal write succeeds", async (t) => {
  const f = sandbox(t);
  let host = await openProject(f.p, f.state);
  await host.close();
  const db = new DatabaseSync(join(f.state, f.p.id, "runs.sqlite"));
  db.exec(
    "CREATE TRIGGER refused BEFORE INSERT ON events WHEN NEW.type='terminal' BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  db.close();
  const req = submission("/prepare");
  for (let i = 0; i < 2; i++) {
    host = await openProject(f.p, f.state);
    try {
      const view = await settle(host, req);
      const detail = await host.detail(req);
      for (const r of [view.turns[0], detail]) {
        assert.equal(r.status, "pending");
        assert.equal(r.code, "archive");
        assert.equal(r.patchAvailable, false);
        assert.equal(r.text, "");
      }
      assert.equal(view.usage.attempts, 4);
      assert.equal(view.threads[0].count, 1);
      await assert.rejects(host.detail(req, true));
    } finally {
      await host.close();
    }
  }
});
test("Project edits are scoped and digest-bound; remote and command capabilities default off", async (t) => {
  const f = sandbox(t);
  const ws = await project({
    ...f.p,
    owner,
    state: f.state,
    remote: undefined,
    createUnder: ["src"],
  });
  t.after(() => ws.close());
  const tool = (name) => ws.tools.find((x) => x.name === name);
  const io = {
    ...owner,
    operation: "fixture",
    signal: new AbortController().signal,
    recheck: async () => {},
  };
  assert.equal(tool("command"), undefined);
  assert.ok(!tool("git").input.properties.action.enum.includes("push"));
  const create = {
    action: "create",
    path: "src/a.txt",
    find: "",
    text: "hello",
    expected: "",
  };
  const edit = tool("edit");
  for (const path of [
    "../outside",
    "other/x",
    "src/.git/hooks/x",
    "src/x.pem",
    "node_modules/y",
    "src/../x",
  ])
    await assert.rejects(edit.plan({ ...create, path }, io));
  await assert.rejects(edit.plan(create, { ...io, scope: "other" }));
  const plan = await edit.plan(create, io);
  const receipt = await edit.perform(plan, io);
  await assert.rejects(edit.perform(plan, io));
  const expected = receipt.value.output;
  const move = { ...create, action: "move", expected, text: "src/b.txt" };
  await edit.perform(await edit.plan(move, io), io);
  const del = { ...move, action: "delete", path: move.text };
  await edit.perform(await edit.plan(del, io), io);
  assert.equal(await ws.finish(), "");
  await assert.rejects(
    tool("git").plan({ action: "branch", value: "main" }, io),
  );
  assert.match(readFileSync(join(f.p.root, "sum.mjs"), "utf8"), /a \+ b\);/);
});
test("Studio rejects invalid origins, credentials and cross-project access", async (t) => {
  const f = sandbox(t);
  const { token, origin } = await f.start();
  const send = (body, overrides = {}) =>
    fetch(origin + "/api", {
      method: "POST",
      headers: {
        origin,
        authorization: "Bearer " + token,
        "content-type": "application/json",
        ...overrides,
      },
      body: JSON.stringify(body),
    });
  const request = {
    action: "submit",
    project: "sample",
    ...submission("hello"),
  };
  assert.equal(
    (await send(request, { origin: "http://localhost:1" })).status,
    403,
  );
  assert.equal(
    (await send(request, { authorization: "Bearer no" })).status,
    401,
  );
  assert.equal((await send({ ...request, route: "missing" })).status, 400);
  assert.equal((await send(request)).status, 200);
  assert.equal(
    (await send({ ...request, action: "detail", project: "second" })).status,
    404,
  );
});

test("Pinned Git base preserves excluded files without exposing them to tools or deleting them on push", async (t) => {
  const f = sandbox(t);
  const { execFileSync } = await import("node:child_process");
  const git = (...args) =>
    execFileSync("/usr/bin/git", args, {
      cwd: f.p.root,
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    }).trim();
  git("init", "-q", "-b", "main");
  const { writeFileSync, existsSync } = await import("node:fs");
  writeFileSync(join(f.p.root, "excluded.txt"), "excluded content");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "base",
  );
  git("push", "-q", f.remote, "main");
  f.p.baseCommit = git("rev-parse", "HEAD");
  const host = await openProject(f.p, f.state);
  t.after(() => host.close());
  const req = submission("/prepare");
  for (const prompt of ["/prepare", "/verify", "/publish"]) {
    const result = await settle(host, submission(prompt, req.thread));
    assert.equal(result.turns[0].status, "done");
    assert.ok(!result.turns[0].text.includes("完了しません"));
  }
  assert.equal(
    existsSync(join(f.state, "sample/checkout/excluded.txt")),
    false,
  );
  assert.equal(
    git("--git-dir=" + f.remote, "show", "work/empty:excluded.txt"),
    "excluded content",
  );
  assert.equal(
    git("--git-dir=" + f.remote, "rev-parse", "work/empty^"),
    f.p.baseCommit,
  );
  assert.match(
    git("--git-dir=" + f.remote, "show", "work/empty:sum.mjs"),
    /a \+ b, zero/,
  );
});
