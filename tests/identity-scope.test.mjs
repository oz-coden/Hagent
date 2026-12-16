import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { identity, administrator, everyone } from "@hagent/identity";
import { scopes } from "@hagent/scope";
import { instructions, compose } from "@hagent/instructions";
import { sqlite } from "@hagent/storage-sqlite";
const pepper = randomBytes(32);
const role = (id, priority, permissions = {}, allowances) => ({
  id,
  name: id,
  priority,
  permissions,
  ...(allowances ? { allowances } : {}),
});
test("SQLite retains salted credentials and user ID but no session secrets", async (t) => {
  const db = sqlite(":memory:");
  t.after(() => db.close());
  const store = db.table("identity"),
    a = identity({ pepper, store });
  const original = a.single.id;
  await a.setup("owner", "never-store-me", false);
  await assert.rejects(a.enable("incorrect"));
  await a.enable("never-store-me");
  assert.equal(a.owner, original);
  const other = await a.create(original, "other", "never-store-me");
  const raw = store.get("identity");
  assert.notEqual(raw.users[0].credential.salt, raw.users[1].credential.salt);
  assert.ok(!JSON.stringify(raw).includes("never-store-me"));
  const token = await a.login("other", "never-store-me");
  assert.equal(a.session(token).id, other.id);
  const b = identity({ pepper, store });
  assert.equal(b.session(token), undefined);
  assert.ok(await b.login("owner", "never-store-me"));
  assert.equal(
    await identity({ pepper: randomBytes(32), store }).login(
      "owner",
      "never-store-me",
    ),
    undefined,
  );
});
test("local links are single-use, expire and are distinct from sessions", () => {
  let clock = 0;
  const a = identity({ pepper, now: () => clock, sessionMs: 500 });
  const link = a.localLink();
  assert.equal(a.session(link), undefined);
  const token = a.exchange(link);
  assert.equal(a.session(token).id, a.single.id);
  assert.equal(a.exchange(link), undefined);
  clock = 500;
  assert.equal(a.session(token), undefined);
  const expired = a.localLink();
  clock += 300000;
  assert.equal(a.exchange(expired), undefined);
});
test("higher roles override each field; administrators cannot manage peers or owner", async () => {
  const a = identity({ pepper });
  const { id: o } = await a.setup("owner", "a");
  const { id: u } = await a.create(o, "member", "b"),
    { id: v } = await a.create(o, "other", "c");
  const add = (r) => a.setRole(o, r.id, r);
  add(role(everyone, 0, { chat: "allow" }, { calls: 2 }));
  add(
    role(
      "dev",
      1,
      { chat: "deny", "identity.roles.manage": "allow" },
      { calls: 0 },
    ),
  );
  add(role("pro", 2, { chat: "allow" }, { calls: "unlimited" }));
  a.assign(o, u, ["dev"]);
  assert.equal(a.allowed(u, "chat"), false);
  assert.equal(a.allowance(u, "calls"), 0);
  assert.throws(() => a.assign(u, v, ["pro"]));
  assert.throws(() =>
    a.setRole(u, everyone, role(everyone, 0, { [administrator]: "allow" })),
  );
  a.assign(o, u, ["pro", "dev"]);
  assert.ok(a.allowed(u, "chat"));
  assert.equal(a.allowance(u, "calls"), "unlimited");
  assert.throws(() => add(role("x", 1)));
  add(role("admin", 3, { [administrator]: "allow" }));
  assert.throws(() => add(role("x", 4)));
  add(role("higher", 4, { [administrator]: "allow" }));
  a.assign(o, u, ["admin"]);
  a.assign(o, v, ["higher"]);
  assert.ok(a.allowed(u, "custom"));
  assert.equal(a.allowance(u, "calls"), 2);
  assert.throws(() => a.deleteUser(u, v));
  assert.throws(() => a.setEnabled(u, o, false));
  assert.throws(() => a.setRole(u, "admin", null));
  assert.throws(() => a.assign(u, o, []));
  const session = a.exchange(a.localLink());
  await assert.rejects(a.transfer(o, v, "bad"));
  await a.transfer(o, v, "a");
  assert.equal(a.session(session), undefined);
  assert.equal(a.owner, v);
  assert.equal(a.allowed(o, "custom"), false);
});
test("external links are unique and disabled accounts lose sessions", async () => {
  const a = identity({ pepper }),
    o = (await a.setup("a", "secret")).id,
    u = (await a.create(o, "b", "b")).id;
  a.linkVerified(u, "discord", "42");
  assert.throws(() => a.linkVerified(o, "discord", "42"));
  assert.equal(a.resolve("discord", "42").id, u);
  const token = await a.login("b", "b");
  a.setEnabled(o, u, false);
  assert.equal(a.resolve("discord", "42"), undefined);
  a.setEnabled(o, u, true);
  assert.equal(a.session(token), undefined);
  a.unlink(u, "discord", "42");
  assert.equal(a.resolve("discord", "42"), undefined);
});
test("scope read boundaries apply both ways independently; writes require a grant", () => {
  const closed = { allowOutsideRead: false };
  const s = scopes(
    [
      { id: "web" },
      { id: "private", parentId: "web", policy: { memory: closed } },
      { id: "child", parentId: "private" },
      { id: "other", parentId: "web" },
      { id: "dm" },
      { id: "cli" },
    ],
    ["web", "dm"].map((from, i) => ({
      from,
      to: i ? "cli" : "dm",
      resource: "memory",
      permissions: { read: true },
    })),
  );
  const can = (
    from,
    to,
    resource = "memory",
    operation = "read",
    auth = () => true,
  ) => s.allows({ from, to, resource, operation }, auth);
  assert.ok(can("child", "other"));
  assert.ok(!can("other", "child"));
  assert.ok(can("other", "child", "history"));
  assert.ok(can("private", "child"));
  assert.ok(can("web", "dm"));
  assert.ok(!can("dm", "web"));
  assert.ok(!can("web", "cli"));
  assert.ok(!can("web", "dm", "memory", "write"));
  assert.ok(!can("web", "dm", "memory", "update"));
  assert.ok(!can("web", "dm", "memory", "read", () => false));
  assert.throws(() => scopes([{ id: "loop", parentId: "loop" }]));
});
test("instruction overrides apply only to personal items and never mutate originals", () => {
  const store = new Map(),
    p = instructions("me", store),
    g = instructions("group", store);
  const x = p.add("casual"),
    y = p.add("formal", { enabled: false }),
    z = g.add("group");
  assert.throws(() => p.update(z.id, { text: "oops" }));
  assert.throws(() => p.delete(z.id));
  const host = { ...x, id: "host", text: "policy" };
  assert.equal(
    compose({
      host: [host],
      personal: p.list(),
      overrides: { [x.id]: false, [y.id]: true, host: false },
      groups: [g.list()],
    }),
    "policy\n\nformal\n\ngroup",
  );
  assert.equal(compose({ personal: p.list() }), "casual");
  p.update(x.id, { order: 3 });
  assert.equal(p.list()[0].id, y.id);
  assert.notEqual(p.duplicate(x.id).id, x.id);
});
test("password sessions require configured proof and expire on password change", async () => {
  const a = identity({
    pepper,
    secondFactor: async (_, proof) => proof === "valid",
  });
  const u = await a.setup("me", "first");
  assert.equal(await a.login("me", "first"), undefined);
  const token = await a.login("me", "first", "valid");
  assert.equal(a.session(token).id, u.id);
  await a.changePassword(u.id, "first", "second");
  assert.equal(a.session(token), undefined);
  assert.equal(await a.login("me", "first", "valid"), undefined);
  assert.ok(await a.login("me", "second", "valid"));
});
test("single-user defaults survive migration without changing the ID", async () => {
  const a = identity({ pepper }),
    id = a.single.id;
  a.setRole(id, everyone, role(everyone, 0, { chat: "allow" }, { calls: 5 }));
  assert.equal(a.allowed(id, "chat"), true);
  assert.throws(() => a.setRole(id, "other", role("other", 1)));
  await a.setup("owner", "test");
  assert.equal(a.owner, id);
  const member = await a.create(id, "new", "pass");
  assert.equal(a.allowance(member.id, "calls"), 5);
  assert.equal(a.allowed(member.id, "chat"), true);
});
