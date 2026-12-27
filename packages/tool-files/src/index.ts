import {
  defineTool,
  isToolError,
  ToolError,
  type Fields,
  type Tool,
  type ToolContext,
} from "@hagent/core";
import { browse, page } from "./browse.js";
import { change, type Change } from "./change.js";
import { failureCode, parts, read, reject, workspace } from "./workspace.js";
import { join } from "node:path";

import type { FileLimits, FileToolMap } from "./types.js";
export type { FileLimits } from "./types.js";
export const readOperations = Object.freeze([
  "list_files",
  "read_file",
  "search_files",
] as const);
export const writeOperations = Object.freeze([
  "write_file",
  "edit_file",
  "make_directory",
] as const);
export type FileOperation =
  | (typeof readOperations)[number]
  | (typeof writeOperations)[number]
  | "move_file"
  | "delete_file";

export interface FileOptions {
  root: string;
  operations?: readonly FileOperation[];
  includeHidden?: boolean;
  limits?: Partial<FileLimits>;
  /** Also called on each candidate during directory listing and search. */
  authorize?: (
    request: { operation: FileOperation; path: string },
    context: ToolContext,
  ) => boolean | Promise<boolean>;
}

const defaults: FileLimits = {
  fileBytes: 1024 * 1024,
  resultBytes: 32768,
  entries: 2000,
  matches: 80,
  scanBytes: 8 * 1024 * 1024,
  depth: 12,
};
const path = {
  type: "string",
  minLength: 1,
  maxLength: 4096,
  description: "Relative path with / separators. Use . for the root.",
};
const revision = {
  type: "string",
  pattern: "^[a-f0-9]{64}$",
  description: "Revision returned by read_file.",
};
const text = { type: "string" };
const details: Record<FileOperation, [string, Fields, string[]]> = {
  list_files: [
    "List one directory. Only permitted entries are returned.",
    { path },
    [],
  ],
  read_file: [
    "Read a UTF-8 text file. For a partial result, continue at nextOffset with the same revision. Offsets are UTF-16 units.",
    { path, offset: { type: "integer", minimum: 0 }, revision },
    ["path"],
  ],
  search_files: [
    "Search recursively for literal, case-sensitive text. One match per line. Use read_file for full text.",
    {
      path,
      query: {
        type: "string",
        minLength: 1,
        maxLength: 1024,
        pattern: "^[^\\r\\n]+$",
      },
    },
    ["query"],
  ],
  write_file: [
    "Create a UTF-8 text file. To replace an existing file include its current revision.",
    { path, text, revision },
    ["path", "text"],
  ],
  edit_file: [
    "Replace exactly one occurrence of oldText with newText literally at the specified revision.",
    { path, oldText: { ...text, minLength: 1 }, newText: text, revision },
    ["path", "oldText", "newText", "revision"],
  ],
  make_directory: [
    "Create one new directory under an existing parent.",
    { path },
    ["path"],
  ],
  delete_file: [
    "Delete one regular text file at its current revision.",
    { path, revision },
    ["path", "revision"],
  ],
  move_file: [
    "Move one text file at its current revision. Destination must not exist.",
    { path, destination: path, revision },
    ["path", "destination", "revision"],
  ],
};

type Selected<Ops extends readonly FileOperation[]> = {
  -readonly [K in keyof Ops]: FileToolMap[Ops[K]];
};
export function fileTools<const Ops extends readonly FileOperation[]>(
  options: FileOptions & { operations: Ops },
): Promise<Selected<Ops>>;
export function fileTools(
  options: FileOptions & { operations?: never },
): Promise<Selected<typeof readOperations>>;
export function fileTools(
  options: FileOptions,
): Promise<FileToolMap[FileOperation][]>;
export async function fileTools(
  options: FileOptions,
): Promise<Tool<Fields, object>[]> {
  const {
    authorize,
    includeHidden = false,
    operations = readOperations,
  } = options;
  const limits = { ...defaults, ...options.limits };
  if (
    typeof includeHidden !== "boolean" ||
    !Array.isArray(operations) ||
    operations.some(
      (name) => typeof name !== "string" || !Object.hasOwn(details, name),
    ) ||
    new Set(operations).size !== operations.length
  )
    throw Error("Invalid file permissions");
  if (
    Object.values(limits).some(
      (n) => !Number.isSafeInteger(n) || n < 1 || n > 2147483647,
    ) ||
    limits.resultBytes < 256
  )
    throw Error("Invalid file limits");
  const granted = [...operations];
  const directory = await workspace(options.root);
  let busy = false;
  return granted.map((operation: FileOperation) => {
    const [description, properties, required] = details[operation];
    const mutate = !readOperations.some((name) => name === operation);
    return defineTool<Fields, object>({
      name: operation,
      description,
      parameters: {
        type: "object",
        properties: structuredClone(properties),
        required: [...required],
        additionalProperties: false,
      },
      sideEffect: mutate ? "non-idempotent" : "read",
      cacheable: false,
      async execute(args, context) {
        const { signal } = context;
        const path = (args.path ?? ".") as string;
        const names = parts(path, includeHidden);
        const allow = async (path: string) => {
          signal.throwIfAborted();
          const yes =
            !authorize ||
            (await authorize({ operation, path }, context)) === true;
          signal.throwIfAborted();
          return yes;
        };
        const targets = [path];
        const permit = async () => {
          for (const item of targets)
            if (!(await allow(item)))
              reject("DENIED", "File operation denied.");
        };
        let committed = false;
        try {
          const destination =
            operation === "move_file"
              ? parts(args.destination as string, includeHidden)
              : undefined;
          if (destination) targets.push(args.destination as string);
          await permit();
          if (operation === "list_files" || operation === "search_files")
            return await browse(
              directory,
              names,
              operation === "search_files" ? (args.query as string) : undefined,
              limits,
              includeHidden,
              allow,
              signal,
            );
          if (operation === "read_file") {
            if (!names.length) reject("INVALID_PATH", "Expected a file.");
            const data = await directory(names.slice(0, -1), (dir) =>
              read(join(dir, names.at(-1)!), limits.fileBytes, signal),
            );
            if (args.revision !== undefined && args.revision !== data.revision)
              reject("CONFLICT", "File changed. Restart from the beginning.");
            await permit();
            return page(
              data.text,
              data.revision,
              (args.offset ?? 0) as number,
              limits.resultBytes,
            );
          }
          if (busy) reject("BUSY", "Another file change is in progress.");
          busy = true;
          try {
            // Core has already validated the operation-specific input schema.
            const action = { ...args, kind: operation, destination } as Change;
            return await change(
              directory,
              names,
              action,
              limits.fileBytes,
              signal,
              permit,
              () => {
                committed = true;
              },
            );
          } finally {
            busy = false;
          }
        } catch (error) {
          signal.throwIfAborted();
          if (isToolError(error)) throw error;
          if (!committed) {
            const code = failureCode(error);
            if (code === "ENOENT")
              reject("NOT_FOUND", "File or parent directory not found.");
            if (code === "EEXIST")
              reject("EXISTS", "Destination already exists.");
          }
          throw new ToolError({
            code: "FILE_FAILED",
            message: "File operation failed.",
            outcome: committed ? "unknown" : "not-executed",
          });
        }
      },
    });
  });
}
