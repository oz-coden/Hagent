import { spawnSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join, dirname, isAbsolute } from "node:path";
import { check, load, hash } from "./files.js";
export type Remote = { url: string; push?: boolean; askpass?: string };
const env = {
  GIT_OPTIONAL_LOCKS: "0",
  PATH: "/usr/bin:/bin",
  HOME: "/nonexistent",
  LC_ALL: "C.UTF-8",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Development",
  GIT_AUTHOR_EMAIL: "development@localhost",
  GIT_COMMITTER_NAME: "Development",
  GIT_COMMITTER_EMAIL: "development@localhost",
};
const fixed = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "http.followRedirects=false",
  "-c",
  "gc.auto=0",
  "-c",
  "commit.gpgSign=false",
];
const exe = "/usr/bin/git";
const ref = /^work\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
export function branch(value: string) {
  check(ref.test(value));
}
export async function repository(
  state: string,
  source: string,
  allow: string[],
  remote?: Remote,
  baseCommit?: string,
) {
  const root = join(state, "checkout");
  const options = {
    cwd: root,
    env,
    encoding: "utf8" as const,
    maxBuffer: 8 * 1024 * 1024,
    timeout: 15000,
  };
  const run = (
    args: string[],
    extra: { input?: Buffer; env?: NodeJS.ProcessEnv } = {},
  ) => {
    const r = spawnSync(exe, [...fixed, ...args], { ...options, ...extra });
    check(r.status === 0);
    return r.stdout;
  };
  const git = (...args: string[]) => run(args);
  // The index retains unselected entries. Nothing checks those blobs out.
  const records = () =>
    git("ls-files", "--stage", "-z").split("\0").filter(Boolean);
  if (remote) {
    check(
      typeof remote.url === "string" &&
        [undefined, true, false].includes(remote.push),
    );
    if (isAbsolute(remote.url))
      check(realpathSync(remote.url) === remote.url && !remote.askpass);
    else {
      const u = new URL(remote.url);
      check(
        u.protocol === "https:" &&
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash &&
          u.href === remote.url,
      );
      if (remote.askpass)
        check(
          /^\/[\w./-]+$/.test(remote.askpass) &&
            realpathSync(remote.askpass) === remote.askpass,
        );
    }
  }
  async function transfer(args: string[], signal: AbortSignal) {
    check(remote);
    await promisify(execFile)(exe, [...fixed, ...args], {
      ...options,
      timeout: 120000,
      signal,
      env: {
        ...env,
        GIT_ALLOW_PROTOCOL: isAbsolute(remote.url) ? "file" : "https",
        ...(remote.askpass && { GIT_ASKPASS: remote.askpass }),
      },
    });
  }
  const head = () => git("rev-parse", "HEAD").trim();
  const current = () => git("symbolic-ref", "--short", "HEAD").trim();
  const metadata = join(state, "baseline.json");
  const policy = hash(JSON.stringify([source, allow, remote?.url, baseCommit]));
  if (!existsSync(metadata)) {
    check(!existsSync(root));
    const seed = load(source, allow);
    mkdirSync(root, { mode: 0o700 });
    try {
      git("init", "--template=", "-b", "main");
      for (const [file, f] of seed) {
        const dest = join(root, file);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        writeFileSync(dest, f.text, {
          flag: "wx",
          mode: f.executable ? 0o700 : 0o600,
        });
      }
      git("add", "-f", "-A");
      if (baseCommit) {
        check(remote && /^[0-9a-f]{40}$/.test(baseCommit));
        await transfer(
          [
            "fetch",
            "--no-tags",
            "--no-recurse-submodules",
            remote.url,
            baseCommit,
          ],
          AbortSignal.timeout(120000),
        );
        const selected = new Set(records());
        git("read-tree", baseCommit);
        const excluded: string[] = [];
        for (const entry of records()) {
          if (!selected.delete(entry))
            excluded.push(entry.slice(entry.indexOf("\t") + 1));
        }
        check(selected.size === 0);
        if (excluded.length)
          run(["update-index", "--skip-worktree", "-z", "--stdin"], {
            input: Buffer.from(excluded.join("\0") + "\0"),
          });
        check(!git("diff", "--name-only"));
        git("update-ref", "refs/heads/main", baseCommit);
      } else git("commit", "-m", "Import reviewed project files");
      writeFileSync(metadata, JSON.stringify({ policy, base: head() }), {
        flag: "wx",
        mode: 0o600,
      });
    } catch (e) {
      rmSync(root, { recursive: true, force: true });
      throw e;
    }
  }
  const meta = JSON.parse(readFileSync(metadata, "utf8"));
  check(
    meta.policy === policy &&
      /^[a-f0-9]{40}$/.test(meta.base) &&
      realpathSync(root) === root,
  );
  const hidden = git("ls-files", "-t", "-z")
    .split("\0")
    .filter((x) => x.startsWith("S "))
    .map((x) => x.slice(2));
  const list = () =>
    git("ls-files", "-t", "-z", "--cached", "--others")
      .split("\0")
      .filter((x) => x && !x.startsWith("S "))
      .map((x) => x.slice(2))
      // The index can still name a deleted file now occupied by a directory.
      // A missing child of a directory replaced by a file is also a deletion.
      .filter((f) => {
        const path = join(root, f);
        try {
          const st = lstatSync(path);
          if (st.isDirectory()) return false;
          check(st.isFile());
          return true;
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") return false;
          throw e;
        }
      })
      .sort();
  const permitted = (file: string) =>
    !hidden.some(
      (x) => x === file || x.startsWith(file + "/") || file.startsWith(x + "/"),
    );
  function patch() {
    const index = join(state, "snapshot.index");
    copyFileSync(join(root, ".git", "index"), index);
    const opts = { env: { ...env, GIT_INDEX_FILE: index } };
    try {
      run(["add", "-A", "-f"], opts);
      return run(
        [
          "diff",
          "--binary",
          "--cached",
          "--no-ext-diff",
          "--no-textconv",
          meta.base,
          "--",
        ],
        opts,
      );
    } finally {
      rmSync(index, { force: true });
    }
  }
  function summary() {
    return {
      branch: current(),
      head: head(),
      changes: git("status", "--porcelain", "-uall").slice(0, 3000),
    };
  }
  async function change(action: string, value: string, signal: AbortSignal) {
    if (action === "commit") {
      git("add", "-A", "-f");
      if (!git("status", "--porcelain")) return { output: "No changes" };
      git("commit", "-m", value);
    } else if (action === "branch" || action === "switch") {
      branch(value);
      if (action === "branch") {
        git("switch", "--no-guess", "-c", value);
      } else {
        if (git("status", "--porcelain"))
          return {
            refusal: "dirty-tree",
            output: JSON.stringify({
              ...summary(),
              error: "Commit changes before switching",
            }),
          };
        git("switch", "--no-guess", value);
      }
    } else {
      check(remote);
      if (action === "fetch") {
        await transfer(
          [
            "fetch",
            "--no-tags",
            "--no-recurse-submodules",
            remote.url,
            "refs/heads/*:refs/remotes/origin/*",
          ],
          signal,
        );
      } else {
        check(action === "push" && remote.push === true);
        branch(current());
        await transfer(
          [
            "push",
            "--no-follow-tags",
            "--recurse-submodules=no",
            remote.url,
            "HEAD:refs/heads/" + current(),
          ],
          signal,
        );
      }
    }
    return { output: JSON.stringify(summary()) };
  }
  return {
    root,
    patch,
    list,
    summary,
    change,
    permitted,
    exists: (ref: string) => git("branch", "--list", ref).trim() !== "",
    log: () =>
      git("branch", "-a", "-v", "--no-abbrev").slice(0, 4000) +
      "\n" +
      git("log", "-12", "--oneline").slice(0, 4000),
  };
}
