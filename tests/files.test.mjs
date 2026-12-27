import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  rm,
  writeFile,
  readFile,
  symlink,
  link,
  readdir,
  mkdir,
  rename,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileTools, readOperations, writeOperations } from "@hagent/tool-files";
import { invokeTool, tryInvokeTool, run } from "@hagent/core";

const all = [...readOperations, ...writeOperations, "move_file", "delete_file"];
async function setup(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), "hagent-file-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "work");
  await mkdir(root);
  const tools = await fileTools({ root, ...options });
  const lookup = (name) => tools.find((tool) => tool.name === name);
  const call = (name, args = {}, ctx) => invokeTool(lookup(name), args, ctx);
  const fails = async (name, args, code) => {
    const r = await tryInvokeTool(lookup(name), args);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, code);
    assert.equal(r.error.outcome, "not-executed");
    assert.ok(!JSON.stringify(r).includes(home));
  };
  return { root, home, tools, call, fails };
}

test("files default to scoped reads and reject private paths, aliases and links", async (t) => {
  const { root, home, call, fails, tools } = await setup(t);
  assert.deepEqual(
    tools.map((t) => t.name),
    readOperations,
  );
  const outside = join(home, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "other"), "outside");
  await writeFile(join(root, ".env"), "private");
  await writeFile(join(root, "ok"), "sample");
  await link(join(outside, "other"), join(root, "hard"));
  await symlink(outside, join(root, "escape"), "dir");
  await symlink(join(outside, "other"), join(root, "alias"));
  for (const path of [
    "../outside/other",
    "a/../ok",
    "./ok",
    "/tmp/x",
    "C:\\x",
    "C:x",
    "ok:1",
    "a//b",
    "a\0b",
    ".env",
    "x/./y",
  ])
    await fails("read_file", { path }, "INVALID_PATH");
  for (const path of ["hard", "escape/other", "alias"])
    await fails("read_file", { path }, "UNSAFE_PATH");
  assert.deepEqual((await call("list_files")).entries, [
    { path: "ok", kind: "file" },
  ]);
  assert.deepEqual(
    (await call("search_files", { query: "outside" })).matches,
    [],
  );
  await rename(root, root + ".old");
  await mkdir(root);
  await writeFile(join(root, "ok"), "other root");
  await fails("read_file", { path: "ok" }, "UNSAFE_PATH");
});

test("files preserve UTF-8, CRLF and BOM across bounded reads and reject stale pages", async (t) => {
  const { root, call, fails } = await setup(t, {
    limits: { resultBytes: 256, fileBytes: 2048 },
  });
  const path = "text";
  const text = "\ufeff" + "🍵\r\nあ".repeat(100);
  await writeFile(join(root, path), text);
  let offset = 0,
    combined = "",
    revision;
  while (offset !== null) {
    const part = await call("read_file", {
      path,
      offset,
      ...(revision && { revision }),
    });
    assert.ok(part.text.isWellFormed());
    assert.ok(Buffer.byteLength(JSON.stringify(part)) <= 256);
    combined += part.text;
    offset = part.nextOffset;
    revision = part.revision;
  }
  assert.equal(combined, text);
  await fails("read_file", { path, offset: 2 }, "INVALID_OFFSET");
  await writeFile(join(root, path), "changed");
  await fails("read_file", { path, revision }, "CONFLICT");
  for (const bad of [Buffer.from([255]), Buffer.from([0, 1, 2])]) {
    await writeFile(join(root, path), bad);
    await fails("read_file", { path }, "NOT_TEXT");
  }
  await writeFile(join(root, path), "あ".repeat(700));
  await fails("read_file", { path }, "TOO_LARGE");
});

test("file writes require explicit grants, exact versions and unambiguous edits", async (t) => {
  const { root, call, fails } = await setup(t, {
    operations: all,
    limits: { fileBytes: 24 },
  });
  await call("make_directory", { path: "notes" });
  const path = "notes/a";
  const original = await call("write_file", { path, text: "aaa あ" });
  await fails("write_file", { path, text: "other" }, "EXISTS");
  await fails(
    "edit_file",
    { path, revision: original.revision, oldText: "aa", newText: "x" },
    "AMBIGUOUS_EDIT",
  );
  await fails(
    "edit_file",
    { path, revision: original.revision, oldText: "z", newText: "x" },
    "AMBIGUOUS_EDIT",
  );
  await fails(
    "write_file",
    { path, revision: original.revision, text: "あ".repeat(9) },
    "TOO_LARGE",
  );
  const edited = await call("edit_file", {
    path,
    oldText: "あ",
    newText: "$&🍵",
    revision: original.revision,
  });
  assert.equal((await call("read_file", { path })).text, "aaa $&🍵");
  await fails(
    "write_file",
    { path, text: "x", revision: original.revision },
    "CONFLICT",
  );
  await fails("delete_file", { path, revision: original.revision }, "CONFLICT");
  await fails("delete_file", { path }, "INVALID_ARGUMENTS");
  const { revision } = await call("write_file", {
    path,
    text: "new",
    revision: edited.revision,
  });
  await call("write_file", { path: "keep", text: "keep" });
  await fails("move_file", { path, destination: "keep", revision }, "EXISTS");
  await call("move_file", { path, destination: "notes/b", revision });
  await call("delete_file", { path: "notes/b", revision });
  assert.deepEqual(await readdir(join(root, "notes")), []);
  assert.equal(await readFile(join(root, "keep"), "utf8"), "keep");
});

test("file permissions are applied to discovery, search, move and final commit", async (t) => {
  let deny = false,
    checks = 0;
  const { root, call, fails } = await setup(t, {
    operations: all,
    authorize({ operation, path }) {
      if (path.startsWith("private")) return false;
      if (operation === "write_file" && ++checks === 2) deny = true;
      return !deny;
    },
  });
  await writeFile(join(root, "private"), "x");
  await writeFile(join(root, "public"), "first\nx");
  assert.deepEqual(
    (await call("list_files")).entries.map((e) => e.path),
    ["public"],
  );
  assert.deepEqual((await call("search_files", { query: "x" })).matches, [
    { line: 2, path: "public", offset: 6, text: "x" },
  ]);
  const { revision } = await call("read_file", { path: "public" });
  await fails(
    "move_file",
    { path: "public", destination: "private2", revision },
    "DENIED",
  );
  await fails(
    "write_file",
    { path: "public", text: "overwrite", revision },
    "DENIED",
  );
  assert.equal(await readFile(join(root, "public"), "utf8"), "first\nx");
  assert.deepEqual((await readdir(root)).sort(), ["private", "public"]);
});

test("file changes serialize conflicting operations and respect cancellation", async (t) => {
  const pending = Promise.withResolvers(),
    resume = Promise.withResolvers();
  let n = 0;
  const { root, call, fails } = await setup(t, {
    operations: all,
    async authorize({ operation }) {
      if (operation === "write_file" && ++n === 2) {
        pending.resolve();
        await resume.promise;
      }
      return true;
    },
  });
  const controller = new AbortController();
  const write = call(
    "write_file",
    { path: "file", text: "test" },
    { signal: controller.signal },
  );
  await pending.promise;
  await fails("write_file", { path: "file", text: "x" }, "BUSY");
  controller.abort();
  resume.resolve();
  await assert.rejects(write, { name: "AbortError" });
  await new Promise((r) => setImmediate(r));
  await assert.rejects(stat(join(root, "file")), { code: "ENOENT" });
});

test("files work in a Core run and enforce recursive search budgets", async (t) => {
  const { root, tools, call } = await setup(t, { limits: { matches: 1 } });
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs", "a"), "a.*\na.*\n");
  const result = await call("search_files", { query: ".*" });
  assert.ok(result.truncated);
  assert.equal(result.matches.length, 1);
  const r = await run("read", {
    tools,
    model: "test",
    provider: {
      capabilities: { streaming: false, tools: true },
      async generate({ messages }) {
        const last = messages.at(-1);
        return last.role === "tool"
          ? { text: JSON.parse(last.text).text }
          : {
              text: "",
              calls: [
                { name: "read_file", id: "one", args: { path: "docs/a" } },
              ],
            };
      },
    },
  });
  assert.equal(r.text, "a.*\na.*\n");
});

test("file grants are snapshots and a directory moved during authorization cannot receive a write", async (t) => {
  let checks = 0;
  const { root, home, fails } = await setup(t, {
    operations: all,
    async authorize({ operation }) {
      if (operation === "write_file" && ++checks === 2) {
        await rename(join(root, "docs"), join(home, "moved"));
        await mkdir(join(root, "docs"));
      }
      return true;
    },
  });
  const operations = ["list_files"];
  const pending = fileTools({ root, operations });
  operations.push("delete_file");
  assert.deepEqual(
    (await pending).map((tool) => tool.name),
    ["list_files"],
  );
  await mkdir(join(root, "docs"));
  await fails("write_file", { path: "docs/note", text: "try" }, "CHANGED");
  assert.deepEqual(await readdir(join(home, "moved")), []);
  assert.deepEqual(await readdir(join(root, "docs")), []);
});
