import { link, mkdir, open, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { read, reject, revision, same, type Directory } from "./workspace.js";

export type Change =
  | { kind: "make_directory" }
  | { kind: "delete_file"; revision: string }
  | { kind: "move_file"; revision: string; destination: string[] }
  | { kind: "write_file"; revision?: string; text: string }
  | { kind: "edit_file"; revision: string; oldText: string; newText: string };

export async function change(
  directory: Directory,
  names: string[],
  action: Change,
  limit: number,
  signal: AbortSignal,
  permit: () => Promise<void>,
  dispatch: () => void,
) {
  if (!names.length) reject("INVALID_PATH", "Choose a path below the root.");
  return directory(names.slice(0, -1), async (dir, verify) => {
    const target = join(dir, names.at(-1)!);
    async function ready() {
      await permit();
      await verify();
      signal.throwIfAborted();
    }
    if (action.kind === "make_directory") {
      await ready();
      await mkdir(target, { mode: 0o700 });
      return { created: true };
    }
    const original =
      action.kind === "write_file" && action.revision === undefined
        ? undefined
        : await read(target, limit, signal);
    if (original && original.revision !== action.revision)
      reject("CONFLICT", "File changed. Read the current revision first.");
    async function recheck() {
      await ready();
      if (original) {
        const current = await read(target, limit, signal);
        if (
          !same(original.info, current.info) ||
          original.info.mode !== current.info.mode ||
          original.revision !== current.revision
        )
          reject("CONFLICT", "File changed. Read the current revision first.");
      }
      signal.throwIfAborted();
    }
    if (action.kind === "delete_file") {
      await recheck();
      await unlink(target);
      return { deleted: true };
    }
    if (action.kind === "move_file") {
      const to = action.destination;
      if (!to.length) reject("INVALID_PATH", "Choose a file name.");
      return directory(to.slice(0, -1), async (parent, verifyDestination) => {
        await recheck();
        await verifyDestination();
        signal.throwIfAborted();
        // link is exclusive. If unlink fails both names may exist; do not retry.
        await link(target, join(parent, to.at(-1)!));
        dispatch();
        await unlink(target);
        return { moved: true, revision: action.revision };
      });
    }
    let text: string;
    if (action.kind === "edit_file") {
      const before = original!.text;
      const offset = before.indexOf(action.oldText);
      if (
        !action.oldText ||
        offset < 0 ||
        before.indexOf(action.oldText, offset + 1) !== -1
      )
        reject("AMBIGUOUS_EDIT", "oldText must match exactly once.");
      text =
        before.slice(0, offset) +
        action.newText +
        before.slice(offset + action.oldText.length);
    } else text = action.text;
    if (!text.isWellFormed() || text.includes("\0"))
      reject("NOT_TEXT", "Expected UTF-8 text without NUL.");
    if (Buffer.byteLength(text) > limit)
      reject("TOO_LARGE", "File exceeds the byte limit.");
    const data = Buffer.from(text);
    const temp = join(dir, ".hagent-tmp-" + randomUUID());
    const handle = await open(temp, "wx", 0o600);
    let cleanup = true;
    try {
      try {
        await handle.writeFile(data, { signal });
        if (original) await handle.chmod(original.info.mode & 0o777);
      } finally {
        await handle.close();
      }
      await recheck();
      if (original) {
        await rename(temp, target);
        cleanup = false;
      } else {
        await link(temp, target);
        dispatch();
      }
      return {
        created: !original,
        revision: revision(data),
        bytes: data.length,
      };
    } finally {
      if (cleanup) await unlink(temp);
    }
  });
}
