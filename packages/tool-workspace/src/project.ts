import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  renameSync,
  writeFileSync,
  unlinkSync,
  readdirSync,
  rmdirSync,
  realpathSync,
  lstatSync,
  openSync,
  fsyncSync,
  closeSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Context, Tool, Identity, Obj, EffectIO } from "hargeness";
import { check, hash, load, pathAllowed, revision } from "./files.js";
import { projectRunner, type RunnerOptions } from "./commands.js";
import { branch, repository, type Remote } from "./repository.js";

export type ProjectOptions = RunnerOptions & {
  state: string;
  owner: Identity;
  root: string;
  allow: string[];
  createUnder: string[];
  remote?: Remote;
  baseCommit?: string;
};
const string = { type: "string" },
  page = { type: "integer", minimum: 0 },
  step = { type: "integer", minimum: 1 };
const schema = (properties: Obj) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const output = schema({
  output: string,
  exit: { type: "integer" },
  command: string,
});
function response(command: string, output: string, exit = 0) {
  return { value: { command, output: output.slice(0, 14000), exit } };
}
function sync(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
// This directory is private to the broker. Tools never receive a host
// descriptor, and command containers see only a fresh snapshot.
export async function project(options: ProjectOptions) {
  const cfg = structuredClone(options);
  const { owner, state, root, allow, createUnder, persist, commands, remote } =
    cfg;
  const d = lstatSync(state);
  check(
    d.isDirectory() &&
      d.uid === process.getuid!() &&
      (d.mode & 0o077) === 0 &&
      realpathSync(state) === state,
  );
  check(
    realpathSync(root) === root &&
      relative(root, state).startsWith("../") &&
      relative(state, root).startsWith("../"),
  );
  check(
    allow.length > 0 &&
      new Set(allow).size === allow.length &&
      allow.length <= 5000,
  );
  function safe(file: string) {
    pathAllowed(file);
    check(!persist.includes(file.split("/")[0]!));
  }
  allow.forEach(safe);
  for (const prefix of createUnder) if (prefix !== ".") safe(prefix);
  const repo = await repository(state, root, allow, remote, cfg.baseCommit);
  const runner = Object.keys(commands).length
    ? await projectRunner(state, cfg)
    : null;
  function snapshot() {
    const files = repo.list();
    check(files.length <= 5000);
    files.forEach(safe);
    return load(repo.root, files);
  }
  function access(c: Context) {
    c.signal.throwIfAborted();
    check(
      owner.scope === c.scope &&
        owner.principal === c.principal &&
        owner.audience === c.audience,
    );
  }
  function created(file: string, files: ReturnType<typeof snapshot>) {
    safe(file);
    check(
      repo.permitted(file) &&
        !files.has(file) &&
        (allow.includes(file) ||
          createUnder.some((p) => p === "." || file.startsWith(p + "/"))),
    );
    for (const other of files.keys())
      check(!other.startsWith(file + "/") && !file.startsWith(other + "/"));
  }
  // Old checkouts can contain empty directory trees after moves or deletes.
  // Only rmdir empty directories, never remove a file or follow a link.
  function clearEmptyTree(path: string) {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st?.isDirectory()) return;
    for (const child of readdirSync(path, { withFileTypes: true })) {
      check(child.isDirectory());
      clearEmptyTree(join(path, child.name));
    }
    rmdirSync(path);
  }
  function put(file: string, text: string, executable = false) {
    const dest = join(repo.root, file);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    const tmp = join(state, "edit-" + randomUUID());
    writeFileSync(tmp, text, {
      flag: "wx",
      mode: executable ? 0o700 : 0o600,
      flush: true,
    });
    clearEmptyTree(dest);
    renameSync(tmp, dest);
    sync(dirname(dest));
  }
  function edit(x: Obj, apply: boolean) {
    const files = snapshot(),
      f = String(x.path),
      action = x.action;
    safe(f);
    const old = files.get(f);
    if (action === "create") {
      created(f, files);
      check(x.expected === "");
    } else check(old && x.expected === hash(old.text));
    const src = join(repo.root, f);
    if (action === "move") {
      const target = String(x.text);
      created(target, files);
      if (apply) {
        const dest = join(repo.root, target);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        clearEmptyTree(dest);
        renameSync(src, dest);
        sync(dirname(dest));
        sync(dirname(src));
      }
      return target;
    }
    if (action === "delete") {
      if (apply) {
        unlinkSync(src);
        sync(dirname(src));
      }
      return "deleted";
    }
    let text = String(x.text);
    if (action === "replace") {
      const match = String(x.find);
      check(old && match && old.text.split(match).length === 2);
      text = old.text.replace(match, () => text);
    }
    check(
      !text.includes("\0") &&
        Buffer.from(text).toString("utf8") === text &&
        Buffer.byteLength(text) <= 1048576,
    );
    check(
      !/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{24,}/.test(
        text,
      ),
    );
    check(files.size + (old ? 0 : 1) <= 5000);
    let size = Buffer.byteLength(text);
    for (const [name, file] of files)
      if (name !== f) size += Buffer.byteLength(file.text);
    check(size <= 33554432);
    if (apply) put(f, text, old?.executable);
    return hash(text);
  }
  const tools: Tool[] = [];
  let busy: Promise<unknown> | undefined;
  function effect(
    name: string,
    description: string,
    props: Obj,
    validate: (x: Obj) => void,
    perform: (
      x: Obj,
      c: EffectIO,
    ) => Promise<ReturnType<typeof response> & { refusal?: string }>,
  ) {
    tools.push({
      name,
      version: name === "edit" ? "2" : "1",
      ...(name === "edit" && { operationKey: "call" as const }),
      description,
      input: schema(props),
      output,
      effect: name === "edit" ? "write" : "execute",
      approval: "policy",
      async plan(x, c) {
        access(c);
        check(!busy);
        validate(x);
        const current = repo.summary();
        return {
          normalized: {
            ...x,
            revision: revision(snapshot()),
            head: current.head,
          },
          // Only reviewed relative paths, profile IDs and branch names. Never
          // store file contents, command arguments or commit messages here.
          label:
            name === "edit"
              ? "edit " +
                x.action +
                " " +
                x.path +
                (x.action === "move" ? " -> " + x.text : "")
              : name === "command"
                ? "command " + x.profile
                : "git " +
                  x.action +
                  (x.action === "branch" || x.action === "switch"
                    ? " " + x.value
                    : " " + current.branch),
          resource: "project:" + owner.scope,
          family: name,
        };
      },
      async perform(plan, c) {
        access(c);
        await c.recheck();
        access(c);
        const x = plan.normalized;
        check(
          !busy &&
            x.revision === revision(snapshot()) &&
            x.head === repo.summary().head,
        );
        const task = perform(x, c);
        busy = task;
        try {
          return { ...(await task), receipt: c.operation };
        } finally {
          busy = undefined;
        }
      },
    });
  }
  tools.push(
    {
      name: "inspect_project",
      version: "1",
      effect: "read",
      description:
        "Inspect status, files, log or cumulative patch. offset is file index for files or character offset otherwise.",
      input: schema({
        view: { enum: ["status", "files", "log", "patch"] },
        offset: page,
      }),
      output,
      async invoke(x, c) {
        access(c);
        check(!busy);
        const offset = Number(x.offset);
        const value =
          x.view === "files"
            ? JSON.stringify(repo.list().slice(offset, offset + 40))
            : (x.view === "log"
                ? repo.log()
                : x.view === "patch"
                  ? repo.patch()
                  : JSON.stringify({
                      ...repo.summary(),
                      commands,
                      persist,
                      createUnder,
                      remote: !!remote,
                      push: !!remote?.push,
                    })
              ).slice(offset, offset + 12000);
        return response("inspect", value);
      },
    },
    {
      name: "read",
      version: "1",
      effect: "read",
      description:
        "Read a source file by character offset. Use its digest for editing.",
      input: schema({ path: string, offset: page }),
      output,
      async invoke(x, c) {
        access(c);
        check(!busy);
        const file = String(x.path);
        safe(file);
        const f = load(repo.root, [file]).get(file)!;
        return response(
          "read",
          JSON.stringify({
            digest: hash(f.text),
            length: f.text.length,
            text: f.text.slice(Number(x.offset), Number(x.offset) + 6000),
          }),
        );
      },
    },
  );
  effect(
    "edit",
    "Create, write, replace one unique match, move or delete a source file. expected is current digest (empty for create). text is new content or move destination. Use empty strings for unused fields.",
    {
      action: { enum: ["create", "write", "replace", "move", "delete"] },
      path: string,
      expected: string,
      find: string,
      text: string,
    },
    (x) => edit(x, false),
    async (x) => response("edit " + x.path, edit(x, true)),
  );
  if (runner)
    effect(
      "command",
      "Run a configured command in isolation. Check exit and output. Supply args only for profiles with extra=true. Increment step for intentional reruns.",
      {
        profile: { enum: Object.keys(commands) },
        args: {
          type: "array",
          items: { type: "string", maxLength: 4096 },
          maxItems: 64,
        },
        step,
      },
      (x) => {
        const p = commands[String(x.profile)]!;
        const args = x.args as string[];
        check(
          (!args.length || p.extra) && args.every((a) => !a.includes("\0")),
        );
        if (p.lockfile)
          check(
            repo.permitted("package-lock.json") &&
              (allow.includes("package-lock.json") ||
                createUnder.includes(".")),
          );
      },
      async (x, c) => {
        const name = String(x.profile);
        const r = await runner(
          name,
          x.args as string[],
          snapshot(),
          c.signal,
          c.recheck,
        );
        await c.recheck();
        access(c);
        if (r.lock !== undefined) {
          JSON.parse(r.lock);
          const file = "package-lock.json",
            old = snapshot().get(file);
          edit(
            {
              path: file,
              text: r.lock,
              action: old ? "write" : "create",
              expected: old ? hash(old.text) : "",
            },
            true,
          );
        }
        return response(name, r.output, r.exit);
      },
    );
  effect(
    "git",
    "Manage the private repo. branch creates and switches to work/<name>. switch selects an existing work branch. commit records all changes. fetch updates remote tracking refs. push only publishes the current work branch without force. value is the branch, message, or empty string. Increment step per action.",
    {
      action: {
        enum: [
          "branch",
          "switch",
          "commit",
          ...(remote ? ["fetch"] : []),
          ...(remote?.push ? ["push"] : []),
        ],
      },
      value: string,
      step,
    },
    (x) => {
      if (x.action === "branch" || x.action === "switch") {
        const target = String(x.value);
        branch(target);
        check(repo.exists(target) === (x.action === "switch"));
      }
      if (x.action === "fetch") check(remote);
      if (x.action === "commit")
        check(
          String(x.value).trim() &&
            String(x.value).length <= 1024 &&
            !String(x.value).includes("\0"),
        );
      if (x.action === "push") {
        check(remote?.push === true);
        branch(repo.summary().branch);
      }
    },
    async (x, c) => {
      const r = await repo.change(String(x.action), String(x.value), c.signal);
      return {
        ...response("git " + x.action, r.output, r.refusal ? 1 : 0),
        ...(r.refusal && { refusal: r.refusal }),
      };
    },
  );
  snapshot();
  return {
    tools,
    summary: repo.summary,
    async finish() {
      check(!busy);
      return repo.patch();
    },
    async close() {
      await busy?.catch(() => {});
    },
  };
}
