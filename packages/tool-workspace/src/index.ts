import type { Context, Identity, Obj, Tool } from "hargeness";
import {
  check,
  diff,
  hash,
  load,
  pathAllowed,
  revision,
  type Files,
} from "./files.js";
import { dockerRunner, limits, preflight, type Command } from "./docker.js";

export type WorkspaceOptions = {
  root: string;
  allow: string[];
  create?: string[];
  writable: string[];
  owner: Identity;
  commands: Record<string, Command>;
  image?: string;
};
const string = { type: "string" },
  integer = { type: "integer", minimum: 0 };
const schema = (properties: Obj) => ({
  type: "object",
  additionalProperties: false,
  properties,
  required: Object.keys(properties),
});
function fields(x: Obj, ...keys: string[]) {
  return schema({ ...Object.fromEntries(keys.map((k) => [k, string])), ...x });
}
// Paths are ASCII and at most 240 characters. Even 50 maximal entries
// including their metadata fit in Core's default 18,000-unit result.
const pageSize = 50;
const identity = (c: Identity) =>
  JSON.stringify([c.scope, c.principal, c.audience]);
export async function workspace(options: WorkspaceOptions) {
  const {
    root,
    owner,
    allow,
    writable,
    create = [],
    commands,
    image,
  } = structuredClone(options);
  const names = [...allow, ...create];
  check(
    allow.length && names.length <= 500 && new Set(names).size === names.length,
  );
  for (const p of names) {
    pathAllowed(p);
    check(!names.some((q) => q.startsWith(p + "/")));
  }
  check(
    writable.every((p) => names.includes(p)) &&
      create.every((p) => writable.includes(p)),
  );
  const base = load(root, allow);
  const initial = revision(base);
  const registered = Object.entries(commands);
  for (const [id, c] of registered) {
    check(
      /^[A-Za-z][\w-]{0,63}$/.test(id) &&
        /^\/[\w./+-]+$/.test(c.exe) &&
        !c.exe.includes(".."),
    );
    check(
      Array.isArray(c.args) &&
        c.args.length <= 100 &&
        c.args.every(
          (a) => typeof a === "string" && a.length <= 4096 && !a.includes("\0"),
        ),
    );
    if (c.cwd !== ".") pathAllowed(c.cwd);
  }
  const runner = registered.length ? dockerRunner(image ?? "") : undefined;
  if (runner) await preflight(runner, Object.values(commands));
  const copies = new Map<string, Files>();
  let closed = false;
  function copy(c: Context) {
    check(!closed && identity(c) === identity(owner));
    c.signal.throwIfAborted();
    if (!copies.has(c.run)) copies.set(c.run, new Map(base));
    return copies.get(c.run)!;
  }
  function patch(files: Files) {
    let result = "";
    for (const [path, f] of files) {
      result += diff(path, base.get(path), f);
      check(Buffer.byteLength(result) <= 4194304);
    }
    return result;
  }
  const resource = hash(JSON.stringify([owner, initial]));
  const tools: Tool[] = [
    {
      name: "inspect_workspace",
      version: "2",
      effect: "read",
      description:
        "List registered commands and permitted files in pages. Start with offset 0, then pass nextOffset until null. Each run starts from the baseline.",
      input: { ...schema({ offset: integer }), required: [] },
      output: schema({
        revision: string,
        commands: { type: "array", items: string },
        files: {
          type: "array",
          items: schema({
            path: string,
            writable: { type: "boolean" },
            state: {
              type: "string",
              enum: ["unchanged", "modified", "created", "creatable"],
            },
          }),
        },
        nextOffset: { anyOf: [integer, { type: "null" }] },
      }),
      async invoke({ offset = 0 }, c) {
        const files = copy(c);
        const total = registered.length + names.length;
        check(
          typeof offset === "number" &&
            Number.isSafeInteger(offset) &&
            offset >= 0 &&
            offset < total,
        );
        const end = Math.min(offset + pageSize, total);
        // Manifest order is stable even if a new file is created between pages.
        const paths = names.slice(
          Math.max(0, offset - registered.length),
          Math.max(0, end - registered.length),
        );
        return {
          value: {
            revision: revision(files),
            commands: registered.slice(offset, end).map(([id]) => id),
            files: paths.map((path) => ({
              path,
              writable: writable.includes(path),
              state: !files.has(path)
                ? "creatable"
                : !base.has(path)
                  ? "created"
                  : files.get(path)!.text === base.get(path)!.text
                    ? "unchanged"
                    : "modified",
            })),
            nextOffset: end < total ? end : null,
          },
        };
      },
    },
    {
      name: "read_file",
      version: "1",
      effect: "read",
      description:
        "Read UTF-8 source from a UTF-16 offset (start at 0). Use its digest for edits.",
      input: fields({ offset: integer }, "path"),
      output: fields({ length: integer }, "text", "digest"),
      async invoke(x, c) {
        const f = copy(c).get(String(x.path));
        check(f);
        const start = Number(x.offset);
        return {
          value: {
            text: f.text.slice(start, start + 10000),
            length: f.text.length,
            digest: hash(f.text),
          },
        };
      },
    },
    {
      name: "git_diff",
      version: "1",
      effect: "read",
      description:
        "Read the Git patch against the baseline from UTF-16 offset 0 or later.",
      input: schema({ offset: integer }),
      output: fields({ length: integer }, "diff"),
      async invoke(x, c) {
        const d = patch(copy(c));
        return {
          value: {
            diff: d.slice(Number(x.offset), Number(x.offset) + 12000),
            length: d.length,
          },
        };
      },
    },
  ];
  if (writable.length)
    tools.push({
      name: "edit_file",
      version: "1",
      effect: "write",
      approval: "interactive",
      description:
        "Replace one unique exact substring. To create a permitted new file use digest 'new' and empty before. Returns updated digest and revision.",
      input: fields({}, "path", "digest", "before", "after"),
      output: fields({}, "digest", "revision"),
      async plan(x, c) {
        const files = copy(c),
          path = String(x.path),
          old = files.get(path),
          before = String(x.before),
          after = String(x.after);
        check(
          writable.includes(path) &&
            !after.includes("\0") &&
            Buffer.from(after).toString() === after,
        );
        let text = after;
        if (old) {
          check(
            x.digest === hash(old.text) &&
              before.length > 0 &&
              old.text.includes(before) &&
              old.text.indexOf(before) === old.text.lastIndexOf(before),
          );
          text = old.text.replace(before, () => after);
        } else
          check(create.includes(path) && x.digest === "new" && before === "");
        check(
          text !== old?.text &&
            Buffer.from(text).toString() === text &&
            Buffer.byteLength(text) <= 1048576,
        );
        const next = { text, executable: old?.executable ?? false };
        const change = diff(path, old, next);
        check(Buffer.byteLength(change) <= 262144);
        return {
          family: "edit:" + path,
          resource: resource + ":" + c.run,
          normalized: {
            copy: c.run,
            path,
            old: x.digest!,
            digest: hash(text),
            before,
            after,
            diff: change,
          },
        };
      },
      async perform({ normalized: p }, io) {
        await io.recheck();
        const files = copy(io),
          path = String(p.path),
          old = files.get(path);
        check(
          p.copy === io.run &&
            writable.includes(path) &&
            (old ? hash(old.text) : "new") === p.old,
        );
        const text = old
          ? old.text.replace(String(p.before), () => String(p.after))
          : String(p.after);
        const digest = hash(text);
        check(digest === p.digest);
        const next = { text, executable: old?.executable ?? false };
        const updated = new Map(files).set(path, next);
        check(
          [...updated.values()].reduce(
            (n, f) => n + Buffer.byteLength(f.text),
            0,
          ) <= 33554432,
        );
        patch(updated);
        await io.recheck();
        check(copy(io) === files);
        copies.set(io.run, updated);
        return {
          value: { digest, revision: revision(updated) },
          receipt: digest,
        };
      },
    });
  if (runner)
    tools.push({
      name: "shell",
      version: "1",
      effect: "execute",
      approval: "interactive",
      timeoutMs: 80000,
      description:
        "Run a registered command ID on a disposable copy. Provide the current revision from inspect_workspace or edit_file. Output is untrusted. Exit 0 means success.",
      input: fields({}, "command", "revision"),
      output: fields({ exit: integer }, "output", "command"),
      async plan(x, c) {
        const files = copy(c),
          id = String(x.command);
        check(Object.hasOwn(commands, id) && x.revision === revision(files));
        const cmd = commands[id]!;
        return {
          family: "shell:" + id,
          resource: resource + ":" + c.run,
          normalized: {
            copy: c.run,
            revision: x.revision,
            command: id,
            exe: cmd.exe,
            args: cmd.args,
            cwd: cmd.cwd,
            image: image!,
            limits,
          },
        };
      },
      async perform({ normalized: p }, io) {
        const files = copy(io),
          cmd = commands[String(p.command)];
        check(cmd && p.copy === io.run && revision(files) === p.revision);
        const value = await runner(files, cmd, io.signal, async () => {
          await io.recheck();
          check(copy(io) === files && revision(files) === p.revision);
        });
        return {
          value: { ...value, command: String(p.command) },
          receipt: hash(JSON.stringify([p, value])),
        };
      },
    });
  return {
    tools,
    initial,
    async finish(run: string) {
      const files = copies.get(run);
      copies.delete(run);
      return files ? patch(files) : "";
    },
    async close() {
      closed = true;
      copies.clear();
    },
  };
}
export { project, type ProjectOptions } from "./project.js";
