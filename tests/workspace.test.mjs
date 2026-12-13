import { DatabaseSync } from "node:sqlite";
import { createAgent } from "hargeness";
import { route, ok, call, calls } from "./fixture.mjs";
import { demo } from "../apps/development/demo.mjs";
import { openStore } from "@hargeness/storage-sqlite";
import { developmentAgent } from "@hargeness/service-runtime";
import { terminal } from "@hargeness/interface-cli";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  linkSync,
  symlinkSync,
  mkdirSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { workspace } from "@hargeness/tool-workspace";
import { preview } from "./web-fixture.mjs";
import { serve } from "../apps/development/server.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "work-")),
    root = join(dir, "source"),
    state = join(dir, "state");
  mkdirSync(root);
  mkdirSync(state, { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(root, "sum.mjs"),
    readFileSync("apps/development/sample/sum.mjs"),
  );
  const config = {
    id: "fixture",
    root,
    allow: ["sum.mjs"],
    writable: ["sum.mjs"],
    commands: {},
    monthlyTokens: 200000,
    runTokens: 50000,
  };
  const owner = { scope: config.id, principal: "owner", audience: "self" };
  return { config, owner, state };
}
test("workspace imports only reviewed regular files and does not silently enable shell", async (t) => {
  const { config, owner } = fixture(t);
  const path = join(config.root, "sum.mjs");
  symlinkSync(path, join(config.root, "link"));
  await assert.rejects(
    workspace({ ...config, owner, allow: ["sum.mjs", "link"] }),
  );
  await assert.rejects(
    workspace({
      ...config,
      owner,
      commands: { test: { exe: "/usr/bin/node", args: [], cwd: "." } },
    }),
  );
  linkSync(path, join(config.root, "other"));
  await assert.rejects(workspace({ ...config, owner }));
});
test("new-file patch applies in a separate tree and revisions remain run-local", async (t) => {
  const { config, owner, state } = fixture(t);
  const ws = await workspace({
    ...config,
    owner,
    create: ["notes.txt"],
    writable: ["notes.txt"],
  });
  const edit = ws.tools.find((x) => x.name === "edit_file");
  const context = {
    ...owner,
    run: "one",
    signal: new AbortController().signal,
    recheck: async () => {},
  };
  const proposed = await edit.plan(
    { path: "notes.txt", digest: "new", before: "", after: "result\n" },
    context,
  );
  await edit.perform(proposed, context);
  await assert.rejects(edit.perform(proposed, context));
  const inspect = ws.tools.find((x) => x.name === "inspect_workspace");
  const other = await inspect.invoke({}, { ...context, run: "two" });
  assert.equal(other.value.files.at(-1).state, "creatable");
  assert.equal(
    (await inspect.invoke({}, context)).value.files.at(-1).state,
    "created",
  );
  const patch = await ws.finish("one");
  assert.equal(await ws.finish("two"), "");
  execFileSync("git", ["apply", "-"], { cwd: state, input: patch });
  assert.equal(readFileSync(join(state, "notes.txt"), "utf8"), "result\n");
  await ws.close();
});

async function session(t, automatic = false) {
  const { config, state } = fixture(t);
  if (automatic) config.autoEdit = ["sum.mjs"];
  const { origin, token } = await preview();
  const app = await serve({ origin, token, state, config });
  t.after(() => app.close());
  return client(origin, token);
}
async function client(origin, token) {
  let csrf = "";
  async function send(path, data) {
    const r = await fetch(origin + path, {
      method: data ? "POST" : "GET",
      headers: {
        origin,
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
        "X-CSRF-Token": csrf,
      },
      body: JSON.stringify(data),
    });
    return { ...(await r.json()), http: r.status };
  }
  csrf = (await send("/session", {})).csrf;
  const { intent } = await send("/intents", {});
  const run = "/runs/" + intent;
  const submit = (text = "空入力") => send("/runs", { intent, text });
  async function waitFor(predicate) {
    for (let i = 0; i < 100; i++) {
      const r = await send(run);
      if (predicate(r)) return r;
      await delay(15);
    }
    throw Error("run did not reach expected state");
  }
  return { send, submit, run, waitFor, intent };
}
test("developer approval cancellation invalidates the decision and patch", async (t) => {
  const { send, run, submit, waitFor } = await session(t);
  const [a, b] = await Promise.all([submit(), submit()]);
  assert.equal(a.http, 200);
  assert.equal(a.run, b.run);
  assert.equal((await submit("changed")).http, 409);
  const request = await waitFor((r) => r.approvals?.length);
  const challenge = request.approvals[0].challenge;
  assert.equal((await send(run + "/patch")).http, 404);
  assert.equal((await send(run + "/cancel", {})).http, 200);
  await waitFor((r) => r.status === "cancelled");
  assert.equal(
    (await send(run + "/decision", { challenge, choice: "approve" })).http,
    409,
  );
  assert.equal((await send(run + "/patch")).http, 404);
});
test("explicit auto-edit policy returns one patch and one accounting record per attempt", async (t) => {
  const { send, run, submit, waitFor } = await session(t, true);
  await submit();
  const r = await waitFor((x) => x.status === "done");
  assert.equal(r.patchAvailable, true);
  assert.match((await send(run + "/patch")).patch, /diff --git/);
  const history = await send("/history");
  assert.equal(history.items.length, 1);
  assert.equal(history.items[0].completedOps, 1);
  assert.equal(history.items[0].otherOps, 0);
  assert.equal(history.items[0].patchAvailable, true);
  assert.ok(history.items[0].acceptedMs > 0);
  assert.equal(history.usage.attempts, 5);
  assert.equal(history.usage.input, 50);
  assert.equal(history.usage.output, 10);
  assert.equal(history.usage.held, 0);
});

test("a trusted CLI host can inject the same tools for one development request", async (t) => {
  const { config, owner, state } = fixture(t);
  const ws = await workspace({ ...config, owner });
  const db = openStore({ ...config, path: join(state, "cli.sqlite"), owner });
  const agent = developmentAgent(
    db,
    {
      provider: demo,
      model: "exercise",
      tools: ws.tools,
      authorize: async () => "allow",
      approve: async () => "allow",
      policyRevision: async () => "test",
    },
    ws,
  );
  try {
    const options = {
      ...owner,
      session: "local",
      developmentIntent: "issue-1",
    };
    assert.equal(await terminal(agent, options), 2);
    assert.equal(await terminal(agent, { ...options, once: "空入力" }), 0);
    const result = await db.lookup(owner, options.developmentIntent);
    assert.equal(result.patchAvailable, true);
    assert.match(await db.patch(owner, result.run), /diff --git/);
  } finally {
    await agent.close();
    await db.close();
    await ws.close();
  }
});

test("all 500 maximum-length file names reach the model in complete pages", async (t) => {
  const { config, owner } = fixture(t);
  const paths = Array.from({ length: 500 }, (_, i) =>
    String(i).padStart(240, "x"),
  );
  for (const path of paths) writeFileSync(join(config.root, path), "test");
  const ws = await workspace({
    ...config,
    owner,
    allow: paths,
    writable: paths,
  });
  const seen = [];
  const agent = createAgent({
    ...route(async ({ messages }) => {
      const last = messages.at(-1);
      if (last.role === "tool") {
        const page = JSON.parse(last.body);
        assert.ok(!page.truncated);
        for (const file of page.files) {
          assert.ok(file.writable);
          assert.equal(file.state, "unchanged");
          seen.push(file.path);
        }
        if (page.nextOffset === null) return ok;
        assert.equal(page.nextOffset, seen.length);
      }
      return calls(
        call(
          String(seen.length),
          "inspect_workspace",
          JSON.stringify({ offset: seen.length }),
        ),
      );
    }),
    authorize: async () => "allow",
    tools: ws.tools.filter((tool) => tool.effect === "read"),
  });
  t.after(async () => {
    await agent.close();
    await ws.close();
  });
  const result = await agent.run({ identity: owner, input: "list" }).result;
  assert.equal(result.kind, "done");
  assert.deepEqual(seen, paths);
});

test("development publishes a single durable terminal state after collecting the patch", async (t) => {
  const { config, owner, state } = fixture(t);
  const path = join(state, "archive.sqlite");
  const options = { ...config, owner, path };
  const ws = await workspace({ ...config, owner });
  let store = openStore(options);
  t.after(async () => {
    await ws.close();
    await store.close();
  });
  for (const mode of [
    "normal",
    "unchanged",
    "collection",
    "write",
    "rollback",
    "receipt",
  ]) {
    const failed = ["collection", "write", "rollback"].includes(mode);
    if (mode === "rollback") {
      // Fail the result update after the terminal event insert in the same transaction.
      await store.close();
      const db = new DatabaseSync(path);
      db.exec(`CREATE TRIGGER fail_result BEFORE UPDATE OF answer ON runs
        WHEN NEW.intent='rollback' BEGIN SELECT RAISE(ABORT,'write failed'); END`);
      db.close();
      store = openStore(options);
    }
    const expected = failed ? "pending" : "done";
    const hasPatch = !failed && mode !== "unchanged";
    const fail = async () => {
      throw Error("simulated failure");
    };
    const agent = developmentAgent(
      {
        ...store,
        async archive(...args) {
          if (mode === "write") return fail();
          await store.archive(...args);
          if (mode === "receipt") return fail();
        },
      },
      {
        provider: demo,
        model: "exercise",
        tools: ws.tools,
        authorize: async () => "allow",
        approve: async () => "allow",
        policyRevision: async () => "test",
      },
      mode === "collection" ? { finish: fail } : ws,
    );
    const received = [],
      observed = [];
    const h = agent.run({
      identity: owner,
      intent: mode,
      input: mode === "unchanged" ? "help" : "空入力",
      onEvent: (e) => {
        if (e.type === "terminal") received.push(e.status);
      },
    });
    h.on((e) => {
      if (e.type === "terminal") observed.push(e.status);
    });
    const result = await h.result;
    await agent.close();
    assert.equal(result.kind, expected);
    assert.deepEqual(received, [expected]);
    assert.deepEqual(observed, [expected]);
    const verify = async () => {
      const row = await store.lookup(owner, mode);
      const [recent] = await store.recent(owner);
      for (const item of [row, recent]) {
        assert.equal(item.run, h.id);
        assert.equal(item.status, expected);
        assert.equal(item.patchAvailable, hasPatch);
        assert.equal(item.code, failed ? "archive" : null);
        assert.ok(item.acceptedMs > 0);
      }
      assert.equal(row.text, failed ? "" : result.text);
      if (hasPatch) assert.match(await store.patch(owner, h.id), /diff --git/);
      else await assert.rejects(store.patch(owner, h.id));
    };
    await verify();
    await store.close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT status FROM events WHERE run=? AND type='terminal'")
        .all(h.id);
      assert.deepEqual(
        rows.map((x) => x.status),
        [expected],
      );
    } finally {
      db.close();
    }
    store = openStore(options);
    await verify();
  }
});

// Hold the writer at a known boundary until Core has made its decision.
// Use the production timeout without depending on a narrowly timed sleep.
describe("development settlement", { concurrency: true }, () => {
  for (const mode of [
    "lost response",
    "late rejection",
    "late write",
    "both writes blocked",
    "class sink",
  ]) {
    test(mode, { timeout: 20000 }, async (t) => {
      const { config, state } = fixture(t);
      const { web, origin, token, who: owner } = await preview();
      const path = join(state, "runs.sqlite");
      const options = { ...config, owner, path };
      const ws = await workspace({ ...config, owner });
      const blocked = mode === "both writes blocked";
      const delayed = [
        "late write",
        "lost response",
        "late rejection",
      ].includes(mode);
      const done = !blocked && mode !== "late write";
      const status = done ? "done" : "pending";
      const code = done ? null : "archive";
      if (blocked) {
        await openStore(options).close();
        const db = new DatabaseSync(path);
        db.exec(`CREATE TRIGGER fail_terminal BEFORE INSERT ON events
          WHEN NEW.type='terminal' BEGIN SELECT RAISE(ABORT,'unavailable'); END`);
        db.close();
      }
      const store = openStore(options);
      const entered = Promise.withResolvers(),
        release = Promise.withResolvers();
      let late,
        writes = 0;
      async function archive(...args) {
        writes++;
        if (mode !== "late write") await store.archive(...args);
        if (delayed) {
          entered.resolve();
          await release.promise;
          if (mode === "late write") return store.archive(...args);
          if (mode === "late rejection") throw Error("lost acknowledgement");
        }
      }
      class Records {
        events = [];
        usageCount = 0;
        async append(event, meta) {
          this.events.push(event.type);
          return store.records.append(event, meta);
        }
        async usage() {
          this.usageCount++;
        }
      }
      const records = mode === "class sink" ? new Records() : store.records;
      const agent = developmentAgent(
        {
          ...store,
          records,
          archive(...args) {
            return (late = archive(...args));
          },
        },
        {
          provider: demo,
          model: "exercise",
          tools: ws.tools,
          authorize: async () => "allow",
          approve: async () => "allow",
          policyRevision: async () => "fixture",
        },
        ws,
      );
      t.after(async () => {
        release.resolve();
        await web.close();
        await agent.close();
        await ws.close();
        await store.close().catch(() => {});
      });
      let handle, atNotification;
      let stale = false;
      const notifications = [];
      await web.start({
        ...store,
        mode: "development",
        session: "fixture",
        async lookup(...args) {
          const row = await store.lookup(...args);
          return stale ? { ...row, status: "running" } : row;
        },
        async recent(...args) {
          const rows = await store.recent(...args);
          return stale
            ? rows.map((row) => ({ ...row, status: "running" }))
            : rows;
        },
        agent: {
          issues: agent.issues,
          run(request) {
            handle = agent.run(request);
            handle.on((e) => {
              if (e.type === "terminal") {
                notifications.push(e.status);
                atNotification = store.lookup(owner, request.intent);
              }
            });
            return handle;
          },
        },
      });
      const { send, submit, run, intent } = await client(origin, token);
      const first = await submit();
      assert.equal(first.http, 200);
      if (delayed) {
        await entered.promise;
        for (const item of [
          await send(run),
          (await send("/history")).items[0],
        ]) {
          assert.equal(item.status, "running");
          assert.equal(item.patchAvailable, false);
        }
        assert.equal((await send(run + "/patch")).http, 404);
      }
      const result = await handle.result;
      assert.equal(result.kind, status);
      assert.equal(result.code ?? null, code);
      const check = (row) => {
        assert.equal(row.run, first.run);
        assert.equal(row.status, status);
        assert.equal(row.code, code);
        assert.equal(row.patchAvailable, done);
        assert.equal(row.completedOps, 1);
        if ("text" in row) assert.equal(row.text, result.text ?? "");
      };
      check(await atNotification);
      const verifyWeb = async () => {
        check(await send(run));
        const history = await send("/history");
        check(history.items[0]);
        assert.equal(history.usage.attempts, 5);
        const response = await send(run + "/patch");
        assert.equal(response.http, done ? 200 : 404);
        if (done) assert.match(response.patch, /diff --git/);
      };
      await verifyWeb();
      release.resolve();
      if (mode === "late write" || mode === "late rejection" || blocked)
        await assert.rejects(late);
      else await late;
      assert.equal((await submit()).run, first.run);
      await verifyWeb();
      if (done) {
        stale = true;
        for (const path of [run, "/history", run + "/patch"])
          assert.equal((await send(path)).http, 503);
        stale = false;
      }
      assert.deepEqual(notifications, [status]);
      assert.equal(writes, 1);
      if (mode === "class sink") {
        assert.ok(records.events.includes("settling"));
        assert.ok(records.usageCount > 0);
      }
      await web.close();
      await agent.close();
      await store.close();
      const db = new DatabaseSync(path, { readOnly: true });
      const terminal = db
        .prepare("SELECT status FROM events WHERE type='terminal'")
        .all();
      db.close();
      assert.deepEqual(
        terminal.map((e) => e.status),
        blocked ? [] : [status],
      );
      const reopened = openStore(options);
      try {
        check(await reopened.lookup(owner, intent));
        check((await reopened.recent(owner))[0]);
        assert.equal((await reopened.report(owner)).attempts, 5);
        if (done)
          assert.match(await reopened.patch(owner, first.run), /diff --git/);
        else await assert.rejects(reopened.patch(owner, first.run));
      } finally {
        await reopened.close();
      }
    });
  }
});
