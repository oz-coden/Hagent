import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { isToolError } from "@hagent/core";
import {
  failureCode,
  read,
  reject,
  validName,
  type Directory,
} from "./workspace.js";

import type { FileLimits } from "./types.js";

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function page(
  text: string,
  revision: string,
  offset: number,
  budget: number,
) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > text.length ||
    (offset < text.length && /[\uDC00-\uDFFF]/.test(text[offset]!))
  )
    reject("INVALID_OFFSET", "Expected a character boundary inside the file.");
  function result(end: number) {
    return {
      revision,
      text: text.slice(offset, end),
      nextOffset: end === text.length ? null : end,
    };
  }
  let lo = offset,
    hi = Math.min(text.length, offset + budget);
  while (lo < hi) {
    const mid = Math.ceil((hi + lo) / 2);
    if (size(result(mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  if (lo < text.length && /[\uDC00-\uDFFF]/.test(text[lo]!)) lo--;
  if (lo <= offset && offset !== text.length)
    reject("RESULT_LIMIT", "Increase the result byte limit.");
  return result(lo);
}

// An entry limit bounds work even in a tree containing no readable files.
export async function browse(
  directory: Directory,
  base: string[],
  query: string | undefined,
  limits: FileLimits,
  hidden: boolean,
  allow: (path: string) => Promise<boolean>,
  signal: AbortSignal,
) {
  const entries: { path: string; kind: "file" | "directory" }[] = [];
  const matches: {
    path: string;
    line: number;
    offset: number;
    text: string;
  }[] = [];
  let remaining = limits.scanBytes,
    visited = 0,
    skipped = 0,
    truncated = false;
  const result = () =>
    query === undefined
      ? { entries, truncated }
      : { matches, truncated, skipped };
  // Reserve the full envelope including separators and counters.
  let bytes = 64;
  function fits(item: object) {
    bytes += size(item) + 1;
    if (bytes > limits.resultBytes) truncated = true;
    return !truncated;
  }
  const queue = [base];
  while (queue.length && !truncated) {
    const names = queue.shift()!;
    await directory(names, async (dir) => {
      const children = await opendir(dir);
      for await (const entry of children) {
        signal.throwIfAborted();
        if (++visited > limits.entries) {
          truncated = true;
          break;
        }
        if (
          !validName(entry.name, hidden) ||
          (!entry.isDirectory() && !entry.isFile())
        )
          continue;
        const child = [...names, entry.name],
          path = child.join("/");
        if (path.length > 4096 || !(await allow(path))) continue;
        const file = join(dir, entry.name);
        try {
          const info = await lstat(file);
          if (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))
            continue;
          if (query === undefined) {
            const item = {
              path,
              kind: info.isDirectory()
                ? ("directory" as const)
                : ("file" as const),
            };
            if (!fits(item)) break;
            entries.push(item);
          } else if (info.isDirectory()) {
            if (child.length - base.length <= limits.depth) queue.push(child);
            else skipped++;
          } else {
            if (info.size > limits.fileBytes) {
              skipped++;
              continue;
            }
            if (info.size > remaining) {
              truncated = true;
              break;
            }
            remaining -= info.size;
            const { text } = await read(file, info.size, signal);
            let start = 0,
              line = 1;
            while (start < text.length) {
              const newline = text.indexOf("\n", start);
              const end = newline < 0 ? text.length : newline;
              const content = text.slice(start, end);
              const index = content.indexOf(query);
              if (index >= 0) {
                const offset = start + index;
                const hit = {
                  path,
                  line,
                  offset,
                  text: content
                    .slice(Math.max(0, index - 80), index + 160)
                    .toWellFormed(),
                };
                if (matches.length >= limits.matches || !fits(hit)) {
                  truncated = true;
                  break;
                }
                matches.push(hit);
              }
              start = end + 1;
              line++;
            }
            if (truncated) break;
          }
        } catch (error) {
          if (signal.aborted) signal.throwIfAborted();
          if (
            !isToolError(error) &&
            !["ENOENT", "EACCES", "EPERM"].includes(String(failureCode(error)))
          )
            throw error;
          skipped++;
        }
      }
    });
  }
  return result();
}
