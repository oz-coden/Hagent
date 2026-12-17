import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { createServer } from "node:net";
import { once } from "node:events";
import { identity } from "@hagent/identity";
import { serveWeb } from "@hagent/interface-web";

function client(url) {
  const origin = new URL(url).origin;
  return (path, token, body, source = origin) =>
    fetch(origin + path, {
      method: body ? "POST" : "GET",
      headers: {
        origin: source,
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
}
test("owner checks apply to all routes, pending execution and restored data", async (t) => {
  const users = identity({
    pepper: randomBytes(32),
    secondFactor: (_, proof) => proof === "ok",
  });
  const owner = await users.setup("owner", "example-owner");
  const guest = await users.create(owner.id, "guest", "example-guest");
  const store = new Map();
  let started = Promise.withResolvers(),
    cancelled = Promise.withResolvers(),
    executed = 0;
  const options = {
    store,
    auth: { ...users, canUse: () => true },
    schedules: {
      allowed: () => ({ notify: "test" }),
      execute() {
        throw Error();
      },
    },
    agent({ userId, publish, signal }) {
      assert.equal(userId, guest.id);
      executed++;
      publish("private.txt", "guest only");
      return {
        model: "test",
        provider: {
          capabilities: { tools: false, streaming: true },
          async generate() {
            started.resolve();
            await new Promise((_, reject) =>
              signal.addEventListener(
                "abort",
                () => {
                  cancelled.resolve();
                  reject(signal.reason);
                },
                { once: true },
              ),
            );
          },
        },
      };
    },
  };
  let host = await serveWeb(options);
  t.after(() => host.close());
  let api = client(host.url);
  const credentials = { name: "guest", password: "example-guest" };
  assert.equal(
    (await api("/login", null, credentials, "https://other.example")).status,
    403,
  );
  assert.equal((await api("/login", null, credentials)).status, 401);
  const { token } = await (
    await api("/login", null, { ...credentials, proof: "ok" })
  ).json();
  const link = users.localLink();
  const root = (await (await api("/exchange", null, { link })).json()).token;
  assert.equal((await api("/exchange", null, { link })).status, 401);
  const ids = await (
    await api("/tasks", token, { userId: owner.id, prompt: "private" })
  ).json();
  await started.promise;
  const c = store.get(ids.conversationId);
  assert.equal(c.userId, guest.id);
  const schedule = (credential, op, body = {}) =>
    api("/command", credential, { action: "schedule", op, ...body });
  const saved = await (
    await schedule(token, "save", {
      key: "once",
      kind: "notify",
      at: Date.now() + 60000,
      text: "private",
      userId: owner.id,
    })
  ).json();
  const id = saved.jobs[0].id;
  assert.deepEqual((await (await schedule(root, "list")).json()).jobs, []);
  assert.equal((await schedule(root, "delete", { id })).status, 409);
  for (const action of ["context", "btw", "compact", "custom"])
    assert.equal(
      (await api("/command", root, { action, ...ids, args: "other" })).status,
      404,
    );
  const file =
    "/files/" + c.id + "/" + ids.taskId + "/" + c.tasks[0].artifacts[0].id;
  assert.equal(await (await api(file, token)).text(), "guest only");
  assert.equal((await api(file, root)).status, 404);
  for (const path of ["/tasks", "/cancel", "/forget"])
    assert.equal(
      (await api(path, root, { ...ids, prompt: "attempt", follow: true }))
        .status,
      404,
    );
  assert.equal(
    (await api("/tasks", token, { ...ids, prompt: "second" })).status,
    202,
  );
  users.setEnabled(owner.id, guest.id, false);
  await cancelled.promise;
  assert.equal((await api(file, token)).status, 401);
  await host.close();
  assert.equal(executed, 1);
  assert.equal(store.get(c.id).tasks[1].status, "cancelled");
  await assert.rejects(
    serveWeb({ store, agent: options.agent }),
    /Authentication required/,
  );
  users.setEnabled(owner.id, guest.id, true);
  host = await serveWeb(options);
  api = client(host.url);
  assert.equal((await api(file, root)).status, 401);
  const next = (
    await (await api("/login", null, { ...credentials, proof: "ok" })).json()
  ).token;
  assert.equal(await (await api(file, next)).text(), "guest only");
  assert.equal((await api("/logout", next, {})).status, 204);
  assert.equal((await api(file, next)).status, 401);
});
test("proxy listener requires canonical HTTPS origin and rejects local links", async (t) => {
  const users = identity({ pepper: randomBytes(32) });
  await users.setup("owner", "example-owner", false);
  const auth = { ...users, canUse: () => true };
  const publicOrigin = "https://chat.example";
  const agent = () => {
    throw Error();
  };
  await assert.rejects(serveWeb({ agent, publicOrigin }));
  await assert.rejects(
    serveWeb({ agent, auth, publicOrigin: "http://chat.example" }),
  );
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((r) => listener.close(r));
  const server = await serveWeb({ port, publicOrigin, auth, agent });
  t.after(() => server.close());
  assert.equal(server.url, publicOrigin + "/");
  function post(path, body, origin = publicOrigin, host = "chat.example") {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method: "POST",
          headers: { host, origin, "content-type": "application/json" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }
  const login = { name: "owner", password: "example-owner" };
  assert.equal(await post("/login", login, publicOrigin, "wrong.example"), 403);
  assert.equal(await post("/login", login, "https://wrong.example"), 403);
  assert.equal(await post("/exchange", { link: users.localLink() }), 403);
  assert.equal(await post("/login", login), 200);
});
test("legacy conversations require explicit assignment before enabling login", async (t) => {
  const store = new Map([
    ["old", { format: 1, id: "old", history: [], tasks: [] }],
  ]);
  const users = identity({ pepper: randomBytes(32) });
  const options = {
    store,
    auth: { ...users, canUse: () => true },
    agent: () => {
      throw Error();
    },
  };
  await assert.rejects(serveWeb(options), /Missing conversation owner/);
  const host = await serveWeb({ ...options, legacyOwnerId: users.single.id });
  t.after(() => host.close());
  assert.equal(store.get("old").userId, users.single.id);
});

import { createMetrics } from "@hagent/metrics";
import { webAdmin } from "@hagent/interface-web";
import { accounting, userLimits } from "@hagent/accounting";
test("management verifies live grants and hierarchy, deduplicates role usage and cleans up disabled users", async (t) => {
  const users = identity({ pepper: randomBytes(32) });
  const owner = await users.setup("owner", "example-owner");
  const guest = await users.create(owner.id, "guest", "example-guest");
  const apiUser = await users.create(owner.id, "api", "example-api");
  const metrics = createMetrics({ groups: [{ by: [] }, { by: ["user"] }] });
  metrics.observe({ user: guest.id })({
    kind: "tool",
    name: "private",
    status: "completed",
  });
  const ledger = accounting(),
    store = new Map(),
    removed = [];
  const host = await serveWeb({
    store,
    auth: webAdmin(users, {
      canUse: () => true,
      ledger,
      metrics,
      purge: async (id) => {
        removed.push(id);
      },
    }),
    agent: () => ({
      model: "test",
      provider: {
        capabilities: { streaming: false, tools: false },
        async generate() {
          return { text: "reply" };
        },
      },
    }),
  });
  t.after(() => host.close());
  const api = client(host.url);
  const login = async (name) =>
    (
      await (
        await api("/login", null, { name, password: "example-" + name })
      ).json()
    ).token;
  const token = await login("owner"),
    reader = await login("guest"),
    other = await login("api");
  const manage = (key, action, data = {}) =>
    api("/manage", key, { action, ...data });
  assert.equal((await manage(reader, "view", { actor: owner.id })).status, 403);
  for (const [id, priority] of [
    ["staff", 2],
    ["audit", 3],
  ]) {
    assert.equal(
      (
        await manage(token, "role", {
          id,
          priority,
          name: id,
          permissions: { "web.admin": "allow", "web.usage.read": "allow" },
        })
      ).status,
      200,
    );
  }
  const roles = ["staff", "audit"];
  await manage(token, "assign", { id: guest.id, roles });
  const view = await (await manage(reader, "view")).json();
  assert.deepEqual(view.actions, ["usage"]);
  assert.ok(!JSON.stringify(view).includes("credential"));
  assert.equal(
    (await manage(reader, "enabled", { id: apiUser.id, enabled: false }))
      .status,
    403,
  );
  assert.equal(
    (
      await manage(reader, "role", {
        id: "admin",
        name: "admin",
        priority: 5,
        permissions: { "identity.administrator": "allow" },
      })
    ).status,
    403,
  );
  const id = ledger.begin(
    "confidential",
    userLimits({ userId: guest.id, allowance: users.allowance }),
  );
  ledger.finish(id, "completed", { cost: 2, usage: { totalTokens: 7 } });
  const usage = await (await manage(reader, "usage", { roles })).json();
  assert.equal(usage.total.tools, 1);
  assert.equal(usage.rows.length, 1);
  assert.equal(usage.total.knownCost, 2);
  assert.ok(!JSON.stringify(usage).includes("confidential"));
  await manage(token, "assign", { id: guest.id, roles: [] });
  assert.equal((await manage(reader, "usage", { roles: [] })).status, 403);
  await manage(token, "role", {
    id: "admin",
    name: "admin",
    priority: 10,
    permissions: { "identity.administrator": "allow" },
  });
  await manage(token, "assign", { id: guest.id, roles: ["admin"] });
  assert.equal(
    (await manage(reader, "reset", { id: owner.id, password: "not-permitted" }))
      .status,
    403,
  );
  assert.equal(
    (
      await manage(reader, "role", {
        id: "admin",
        priority: 11,
        name: "admin",
        permissions: {},
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await manage(reader, "transfer", {
        id: apiUser.id,
        password: "example-guest",
      })
    ).status,
    403,
  );
  await api("/tasks", other, { prompt: "private" });
  assert.equal(store.size, 1);
  assert.equal(
    (await manage(token, "remove", { id: apiUser.id, confirm: "api" })).status,
    403,
  );
  await manage(token, "enabled", { id: apiUser.id, enabled: false });
  assert.equal(
    (await manage(token, "remove", { id: apiUser.id, confirm: "wrong" }))
      .status,
    403,
  );
  assert.deepEqual(
    await (
      await manage(token, "remove", { id: apiUser.id, confirm: "api" })
    ).json(),
    { ok: true },
  );
  assert.deepEqual(removed, [apiUser.id]);
  assert.equal(store.size, 0);
});
test("authenticated single-user upgrade requires password and ends old sessions", async (t) => {
  const users = identity({ pepper: randomBytes(32) });
  const u = await users.setup("owner", "example-owner", false);
  const host = await serveWeb({
    auth: webAdmin(users, { canUse: () => true }),
    agent() {
      throw Error();
    },
  });
  t.after(() => host.close());
  const api = client(host.url),
    { token } = await (
      await api("/login", null, { name: "owner", password: "example-owner" })
    ).json();
  assert.equal(
    (await api("/manage", token, { action: "enable", password: "wrong" }))
      .status,
    403,
  );
  assert.equal(users.owner, null);
  assert.equal(
    (
      await api("/manage", token, {
        action: "enable",
        password: "example-owner",
      })
    ).status,
    200,
  );
  assert.equal(users.owner, u.id);
  assert.equal((await api("/manage", token, { action: "view" })).status, 401);
});

import { memory } from "@hagent/memory";
test("Web memory checks owner, scope, version and live permissions on every operation", async (t) => {
  const users = identity({ pepper: randomBytes(32) });
  const owner = await users.setup("owner", "example-owner");
  const guest = await users.create(owner.id, "guest", "example-guest");
  const store = new Map();
  const mine = memory({ ownerId: owner.id, scope: "home" }, store);
  const secret = memory({ ownerId: guest.id, scope: "home" }, store).save(
    "private",
  );
  const note = mine.save("alpha");
  let deny = "";
  const chats = new Map();
  for (const id of ["mine", "other", "temporary", "excluded", "failed"]) {
    chats.set(id, {
      format: 1,
      id,
      userId: id === "other" ? guest.id : owner.id,
      temporary: id === "temporary",
      history: [],
      tasks: [
        {
          id: "task",
          prompt: "hello",
          createdAt: 1,
          status: id === "failed" ? "failed" : "completed",
          excluded: id === "excluded",
          turns: [],
          artifacts: [],
        },
      ],
    });
  }
  const host = await serveWeb({
    store: chats,
    auth: { ...users, canUse: () => true },
    agent() {
      throw Error();
    },
    memory: {
      store,
      targets: () => ["home", "work"].map((id) => ({ id, name: id })),
      authorize: (id, q) => id === owner.id && q.operation !== deny,
    },
  });
  t.after(() => host.close());
  const api = client(host.url);
  const { token } = await (
    await api("/login", null, { name: "owner", password: "example-owner" })
  ).json();
  const post = (action, data = {}) =>
    api("/memory", token, {
      action,
      scope: "home",
      ownerId: guest.id,
      ...data,
    });
  assert.deepEqual(
    (await (await post("list")).json()).items.map((e) => e.text),
    ["alpha"],
  );
  for (const action of ["delete", "disable", "move", "edit"])
    assert.equal(
      (await post(action, { ...secret, destination: "work" })).status,
      403,
    );
  assert.equal((await post("delete", { ...note, updatedAt: 0 })).status, 403);
  assert.equal(
    (await post("move", { ...note, destination: "other" })).status,
    403,
  );
  for (deny of ["delete", "create", "read"])
    assert.equal(
      (await post("move", { ...note, destination: "work" })).status,
      403,
    );
  assert.deepEqual((await (await post("list")).json()).items, []);
  deny = "";
  assert.equal(
    (await post("move", { ...note, destination: "work" })).status,
    200,
  );
  assert.equal(mine.list().length, 0);
  assert.equal(store.get(secret.id).text, "private");
  assert.equal(store.get(note.id).scope, "work");
  const remember = (conversationId, taskId = "task") =>
    post("remember", { conversationId, taskId, text: "edited" });
  for (const id of ["other", "temporary", "excluded", "failed", "unknown"])
    assert.equal((await remember(id)).status, 403);
  assert.equal((await remember("mine", "unknown")).status, 403);
  deny = "create";
  assert.equal((await remember("mine")).status, 403);
  assert.equal(store.size, 2);
  deny = "";
  assert.equal((await remember("mine")).status, 200);
  assert.equal(mine.list()[0].conversationId, "mine");
  assert.equal(mine.list()[0].text, "edited");
});

test("Memory revisions advance even within a single clock tick", (t) => {
  t.mock.method(Date, "now", () => 1000);
  const store = new Map();
  const view = memory({ scope: "home", access: () => true }, store);
  const note = view.save("first");
  const edited = view.update(note.id, "second");
  view.setEnabled(note.id, false);
  const disabled = store.get(note.id);
  view.move(note.id, "work");
  const moved = store.get(note.id);
  assert.ok(note.updatedAt < edited.updatedAt);
  assert.ok(edited.updatedAt < disabled.updatedAt);
  assert.ok(disabled.updatedAt < moved.updatedAt);
});

test("Web remember authorizes from the actual conversation group, not the supplied destination", async (t) => {
  const { workspace } = await import("@hagent/instructions");
  const ws = workspace({
    catalog: () => ({ models: [{ id: "mock", name: "test" }], tools: [] }),
  });
  ws.edit(
    undefined,
    { kind: "group", revision: 0, name: "A", parent: null, settings: {} },
    [],
  );
  const group = ws.read(undefined).state.groups[0].id;
  const chats = new Map([
    [
      "c",
      {
        id: "c",
        format: 1,
        history: [],
        chat: { group, settings: {} },
        tasks: [
          {
            id: "t",
            prompt: "p",
            createdAt: 1,
            status: "completed",
            turns: [],
            artifacts: [],
          },
        ],
      },
    ],
  ]);
  const store = new Map(),
    seen = [];
  let permit = false;
  const host = await serveWeb({
    workspace: ws,
    store: chats,
    agent() {
      throw Error();
    },
    memory: {
      localOwnerId: "local",
      store,
      targets: () => [{ id: "B", name: "B" }],
      authorize(_, q) {
        seen.push(q);
        return q.from === q.to || permit;
      },
    },
  });
  t.after(() => host.close());
  const token = new URL(host.url).hash.slice(1);
  const save = () =>
    client(host.url)("/memory", token, {
      action: "remember",
      taskId: "t",
      conversationId: "c",
      scope: "B",
      from: "B",
      text: "saved",
    });
  assert.equal((await save()).status, 403);
  assert.equal(store.size, 0);
  assert.deepEqual(seen, [
    { from: group, to: "B", operation: "create", resource: "memory" },
  ]);
  permit = true;
  assert.equal((await save()).status, 200);
  assert.equal([...store.values()][0].scope, "B");
});

test("all revocation listeners run even when an earlier subscriber fails", async () => {
  const users = identity({ pepper: randomBytes(32) });
  const owner = await users.setup("owner", "example-owner");
  const guest = await users.create(owner.id, "guest", "example-guest");
  const seen = [];
  users.onDisabled(() => {
    throw Error("subscriber offline");
  });
  users.onDisabled(async () => {
    throw Error("async subscriber offline");
  });
  users.onDisabled((id) => seen.push(id));
  users.setEnabled(owner.id, guest.id, false);
  users.deleteUser(owner.id, guest.id);
  assert.deepEqual(seen, [guest.id, guest.id]);
});
