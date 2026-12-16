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
