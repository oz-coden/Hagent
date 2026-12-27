import type { Tool } from "@hagent/core";

export interface FileLimits {
  fileBytes: number;
  resultBytes: number;
  entries: number;
  matches: number;
  scanBytes: number;
  depth: number;
}

type Existing = { path: string; revision: string };
type Written = { created: boolean; revision: string; bytes: number };
export interface FileToolMap {
  list_files: Tool<
    { path?: string },
    {
      entries: { path: string; kind: "directory" | "file" }[];
      truncated: boolean;
    }
  >;
  read_file: Tool<
    { path: string; offset?: number; revision?: string },
    { text: string; revision: string; nextOffset: number | null }
  >;
  search_files: Tool<
    { path?: string; query: string },
    {
      matches: { path: string; line: number; offset: number; text: string }[];
      truncated: boolean;
      skipped: number;
    }
  >;
  write_file: Tool<{ path: string; text: string; revision?: string }, Written>;
  edit_file: Tool<Existing & { oldText: string; newText: string }, Written>;
  make_directory: Tool<{ path: string }, { created: boolean }>;
  move_file: Tool<
    Existing & { destination: string },
    { moved: boolean; revision: string }
  >;
  delete_file: Tool<Existing, { deleted: boolean }>;
}
