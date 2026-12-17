import test from "node:test";
import assert from "node:assert/strict";
import { sqlite } from "@hagent/storage-sqlite";
import { workspace } from "@hagent/instructions";
const catalog = () => ({
  models: [
    {
      id: "a",
      name: "A",
      fields: {
        effort: {
          name: "Effort",
          type: "select",
          choices: ["low", "high"],
          default: "low",
        },
        limit: { name: "Limit", type: "number", min: 1, max: 10 },
        suffix: { name: "Suffix", type: "string", maxLength: 2 },
        async: { name: "Async", type: "boolean" },
        tags: { name: "Tags", type: "multiSelect", choices: ["x"] },
      },
    },
    { id: "b", name: "B" },
  ],
  tools: ["shell", "memory_search", "history_search"],
  presets: [
    {
      id: "host",
      name: "Host",
      settings: { model: "b", tools: { shell: false } },
    },
  ],
});
test("references stay live across SQLite reopen, moves preserve data boundaries", (t) => {
  const db = sqlite(":memory:");
  t.after(() => db.close());
  const options = { catalog, store: db.table("settings") };
  let ws = workspace(options);
  const read = () => ws.read("user").state;
  const edit = (change, chats = []) =>
    ws.edit("user", { revision: read().revision, ...change }, chats);
  edit({
    kind: "instruction",
    name: "Style",
    text: "personal",
    enabled: true,
    order: 0,
  });
  const note = read().instructions[0].id;
  edit({
    kind: "preset",
    name: "Work",
    settings: {
      text: "one",
      model: "a",
      values: { effort: "high" },
      tools: { shell: false },
    },
  });
  const preset = read().presets[0].id;
  edit({
    kind: "group",
    name: "A",
    parent: null,
    settings: { text: "A", preset },
  });
  const root = read().groups[0].id;
  edit({ kind: "group", name: "B", parent: root, settings: { text: "B" } });
  const child = read().groups[1].id;
  const chat = { group: child, settings: { text: "chat" } };
  ws = workspace(options);
  const resolve = (once) => ws.resolve("user", chat, once);
  assert.equal(resolve().text, "personal\n\none\n\nA\n\nB\n\nchat");
  assert.equal(resolve().values.effort, "high");
  assert.deepEqual(resolve({ model: "b" }).values, {});
  assert.equal(resolve().tools.includes("shell"), false);
  assert.deepEqual(ws.resolve("user", chat, {}, true).tools, []);
  edit({
    kind: "preset",
    id: preset,
    name: "Work",
    settings: { text: "two", instructions: { [note]: false } },
  });
  assert.equal(resolve().text, "two\n\nA\n\nB\n\nchat");
  assert.throws(() => edit({ kind: "instruction", id: note, remove: true }));
  assert.throws(() => edit({ kind: "preset", id: preset, remove: true }));
  assert.throws(() =>
    edit({ kind: "group", id: root, name: "A", parent: child, confirm: true }),
  );
  assert.throws(() =>
    edit({ kind: "group", id: child, name: "B", parent: null }),
  );
  assert.throws(() => edit({ kind: "group", id: child, remove: true }, [chat]));
  assert.throws(() => ws.resolve("other", chat));
  assert.throws(() =>
    ws.edit(
      "other",
      { kind: "group", revision: 0, id: root, parent: null, name: "bad" },
      [],
    ),
  );
  assert.throws(() => ws.edit("user", { kind: "defaults", revision: 0 }, []));
  assert.equal(resolve().groups.length, 2);
  edit({ kind: "group", id: child, parent: null, name: "B", confirm: true });
  assert.deepEqual(resolve().groups, [child]);
});
test("catalog validates values and rechecks access on every resolution", () => {
  const data = catalog();
  const ws = workspace({ catalog: () => data });
  const resolve = (settings) =>
    ws.resolve(undefined, { group: null, settings });
  const values = {
    effort: "high",
    limit: 4,
    async: false,
    suffix: "ab",
    tags: ["x"],
  };
  assert.deepEqual(resolve({ model: "a", values }).values, values);
  for (const values of [
    { effort: "other" },
    { limit: 11 },
    { suffix: "abc" },
    { tags: ["y"] },
    { async: "false" },
    { headers: {} },
  ])
    assert.throws(() => resolve({ model: "a", values }));
  assert.throws(() => resolve({ tools: { unknown: true } }));
  assert.throws(() => resolve({ apiKey: "bad" }));
  assert.equal(resolve({ preset: "host", model: "a" }).model, "a");
  assert.equal(resolve({ preset: "host" }).model, "b");
  data.models.pop();
  assert.throws(() => resolve({ preset: "host" }));
});

test("a committed revision notifies other hosts even if a listener fails", () => {
  const ws = workspace({ catalog, store: new Map() });
  const seen = [];
  ws.attach(
    () => [],
    () => {
      throw Error("offline");
    },
  );
  ws.attach(
    () => [],
    (id) => seen.push(id),
  );
  const revision = ws.read("user").state.revision;
  ws.edit(
    "user",
    {
      revision,
      kind: "instruction",
      name: "Style",
      text: "short",
      enabled: true,
      order: 0,
    },
    [],
  );
  assert.deepEqual(seen, ["user"]);
  assert.equal(ws.read("user").state.revision, revision + 1);
});
