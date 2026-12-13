import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  chmodSync,
  realpathSync,
} from "node:fs";
import { dirname, join, isAbsolute } from "node:path";
export function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Workspace constraint");
}
export const hash = (text: string) =>
  createHash("sha256").update(text).digest("hex");
export type File = { text: string; executable: boolean };
export type Files = Map<string, File>;
export function pathAllowed(path: string) {
  check(
    typeof path === "string" &&
      path.length <= 240 &&
      path.split("/").every((x) => /^[A-Za-z0-9_][A-Za-z0-9_.@+-]*$/.test(x)),
  );
  check(
    !/(^|\/)(node_modules|credentials?|secrets?|private|id_rsa|id_ed25519|env)([.\/]|$)|\.(pem|key|p12|pfx|env|sqlite|db)$/i.test(
      path,
    ),
  );
}
export function load(root: string, paths: string[]): Files {
  check(
    process.platform === "linux" &&
      process.arch === "x64" &&
      isAbsolute(root) &&
      realpathSync(root) === root,
  );
  const r = spawnSync(
    "/usr/bin/python3",
    ["-I", "-S", fileURLToPath(new URL("../import.py", import.meta.url)), root],
    {
      input: JSON.stringify(paths),
      encoding: "utf8",
      env: { LANG: "C.UTF-8" },
      timeout: 10000,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  check(r.status === 0);
  const data: [string, string, boolean][] = JSON.parse(r.stdout);
  return new Map(
    data.map(([p, text, executable]) => {
      check(
        !/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{24,}/.test(
          text,
        ),
      );
      return [p, { text, executable }];
    }),
  );
}
export function revision(files: Files) {
  return hash(
    JSON.stringify([...files].map(([p, f]) => [p, hash(f.text), f.executable])),
  );
}
// Paths come solely from the reviewed manifest. No external writers have
// access to this fresh private tree. The container receives only the child.
export function materialize(root: string, files: Files) {
  mkdirSync(root, { mode: 0o755, recursive: true });
  for (const [path, f] of files) {
    const dest = join(root, path);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o755 });
    writeFileSync(dest, f.text, { flag: "wx", mode: 0o600 });
    chmodSync(dest, f.executable ? 0o555 : 0o444);
  }
  for (const path of files.keys()) {
    let dir = dirname(join(root, path));
    while (dir !== root) {
      chmodSync(dir, 0o755);
      dir = dirname(dir);
    }
  }
  chmodSync(root, 0o755);
}
export function temporary() {
  return mkdtempSync("/tmp/hargeness-");
}
export function remove(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}
export function diff(path: string, before: File | undefined, after: File) {
  if (before?.text === after.text) return "";
  const dir = temporary();
  try {
    if (before) materialize(join(dir, "a"), new Map([[path, before]]));
    materialize(join(dir, "b"), new Map([[path, after]]));
    const r = spawnSync(
      "/usr/bin/git",
      [
        "diff",
        "--no-index",
        "--no-prefix",
        "--no-ext-diff",
        "--no-textconv",
        "--text",
        "--",
        before ? "a/" + path : "/dev/null",
        "b/" + path,
      ],
      {
        cwd: dir,
        env: {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CEILING_DIRECTORIES: "/tmp",
          LANG: "C",
        },
        encoding: "utf8",
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    check(r.status === 1 && r.stdout.startsWith("diff --git "));
    return r.stdout;
  } finally {
    remove(dir);
  }
}
