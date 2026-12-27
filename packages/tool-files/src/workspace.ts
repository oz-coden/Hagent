import { constants as flags, type Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ToolError } from "@hagent/core";

export function reject(code: string, message: string): never {
  throw new ToolError({ code, message, outcome: "not-executed" });
}

export function validName(name: string, hidden: boolean) {
  return (
    !!name &&
    name.isWellFormed() &&
    !name.includes("\uFFFD") &&
    name !== "." &&
    name !== ".." &&
    (hidden || !name.startsWith(".")) &&
    !name.startsWith(".hagent-tmp-") &&
    !/[\\/:\u0000-\u001f\u007f]/.test(name) &&
    !/[. ]$/.test(name) &&
    !/^(con|nul|prn|aux|com[1-9]|lpt[1-9])(\.|$)/i.test(name)
  );
}

export function parts(path: string, hidden: boolean) {
  if (path === ".") return [];
  if (
    typeof path !== "string" ||
    !path ||
    path.length > 4096 ||
    !path.split("/").every((name) => validName(name, hidden))
  )
    reject("INVALID_PATH", "Use a permitted relative path with / separators.");
  return path.split("/");
}

export function same(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}
export function failureCode(error: unknown) {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

const linux = process.platform === "linux";
const noFollow = flags.O_NOFOLLOW ?? 0;

export async function workspace(root: string) {
  if (typeof root !== "string" || !root.trim())
    throw Error("A workspace directory is required");
  const path = await realpath(root);
  const identity = await lstat(path);
  if (!identity.isDirectory()) throw Error("Expected a workspace directory");

  // On Linux every lookup is relative to an open directory, including the final
  // rename. Do not fall back to unpinned paths if /proc is unavailable.
  return async function directory<T>(
    names: string[],
    fn: (dir: string, verify: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    let dir = path,
      handle: FileHandle | undefined;
    try {
      for (const name of ["", ...names]) {
        if (name) dir = join(dir, name);
        const info = await lstat(dir);
        if (
          !info.isDirectory() ||
          (!name && !same(identity, info)) ||
          info.dev !== identity.dev
        )
          reject("UNSAFE_PATH", "Expected a directory in the workspace.");
        if (linux) {
          const next = await open(
            dir,
            flags.O_RDONLY | flags.O_DIRECTORY | noFollow,
          );
          const prev = handle;
          handle = next;
          await prev?.close();
          if (!same(info, await next.stat()))
            reject("CHANGED", "Directory changed.");
          dir = "/proc/self/fd/" + next.fd;
        } else if ((await realpath(dir)) !== dir) {
          reject("UNSAFE_PATH", "Directory aliases are not permitted.");
        }
      }
      const expected = join(path, ...names);
      const info = handle ? await handle.stat() : await lstat(dir);
      async function verify() {
        // A parent may have been moved while the host checked permissions.
        if (
          (await realpath(dir)) !== expected ||
          !same(info, await lstat(expected))
        )
          reject("CHANGED", "Directory changed.");
      }
      return await fn(dir, verify);
    } finally {
      await handle?.close();
    }
  };
}
export type Directory = Awaited<ReturnType<typeof workspace>>;

export function revision(data: Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

export async function read(path: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const initial = await lstat(path);
  if (!initial.isFile() || initial.nlink !== 1)
    reject("UNSAFE_PATH", "Expected a regular file without links.");
  const handle = await open(
    path,
    flags.O_RDONLY | noFollow | (flags.O_NONBLOCK ?? 0),
  );
  try {
    const info = await handle.stat();
    if (!same(initial, info) || !info.isFile() || info.nlink !== 1)
      reject("CHANGED", "File changed.");
    if (info.size > limit) reject("TOO_LARGE", "File exceeds the byte limit.");
    const data = Buffer.alloc(info.size + 1);
    let used = 0;
    while (used < data.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(
        data,
        used,
        data.length - used,
        null,
      );
      if (!bytesRead) break;
      used += bytesRead;
    }
    const end = await handle.stat();
    if (used !== info.size || info.ctimeMs !== end.ctimeMs || end.nlink !== 1)
      reject("CHANGED", "File changed during read.");
    const body = data.subarray(0, used);
    if (body.includes(0))
      reject("NOT_TEXT", "Expected UTF-8 text without NUL.");
    let text: string;
    try {
      text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
        body,
      );
    } catch {
      reject("NOT_TEXT", "Expected UTF-8 text without NUL.");
    }
    return { text, revision: revision(body), info };
  } finally {
    await handle.close();
  }
}
