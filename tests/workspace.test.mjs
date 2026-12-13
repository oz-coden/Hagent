import { test } from "node:test";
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
  assert.equal(other.value.changed, "");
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
  return { send, submit, run, waitFor };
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
  assert.equal(history.usage.attempts, 5);
  assert.equal(history.usage.input, 50);
  assert.equal(history.usage.output, 10);
  assert.equal(history.usage.held, 0);
});

test("a trusted CLI host can inject the same tools for one development request", async (t) => {
  const { config, owner, state } = fixture(t);
  const { terminal } = await import("@hargeness/interface-cli");
  const { developmentAgent } = await import("@hargeness/service-runtime");
  const { openStore } = await import("@hargeness/storage-sqlite");
  const { demo } = await import("../apps/development/demo.mjs");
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
