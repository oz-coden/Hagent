import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { parse } from "yaml";
import type { Tool } from "@hargeness/core";

export interface Skill {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  "allowed-tools"?: string;
  read(path?: string): Promise<string>;
}

async function file(root: string, path: string) {
  if (!path || isAbsolute(path) || path.split(/[\\/]/).includes(".."))
    throw new Error("Expected a relative skill path");
  const target = await realpath(join(root, path));
  const rel = relative(root, target);
  if (
    isAbsolute(rel) ||
    rel === ".." ||
    rel.startsWith(".." + sep) ||
    !(await stat(target)).isFile()
  )
    throw new Error("Expected a file inside the skill");
  return target;
}

function validate(value: unknown, folder: string): Omit<Skill, "read"> {
  const meta = value as Omit<Skill, "read">;
  if (
    !meta ||
    meta.name !== folder ||
    [...folder].length > 64 ||
    !/^[\p{Ll}\p{Lo}0-9]+(?:-[\p{Ll}\p{Lo}0-9]+)*$/u.test(folder) ||
    typeof meta.description !== "string" ||
    !meta.description.trim() ||
    [...meta.description].length > 1024 ||
    (meta.compatibility !== undefined &&
      (typeof meta.compatibility !== "string" ||
        !meta.compatibility.trim() ||
        [...meta.compatibility].length > 500)) ||
    (meta.license !== undefined && typeof meta.license !== "string") ||
    (meta["allowed-tools"] !== undefined &&
      typeof meta["allowed-tools"] !== "string") ||
    (meta.metadata !== undefined &&
      (!meta.metadata ||
        typeof meta.metadata !== "object" ||
        Array.isArray(meta.metadata) ||
        Object.values(meta.metadata).some((v) => typeof v !== "string")))
  )
    throw new Error("Invalid SKILL.md metadata in " + folder);
  return meta;
}

async function header(path: string, folder: string) {
  const handle = await open(path);
  try {
    const lines: string[] = [];
    let first = true;
    for await (const line of handle.readLines({ autoClose: false })) {
      if (first) {
        if (line.replace(/^\uFEFF/, "").trimEnd() !== "---") break;
        first = false;
      } else if (line.trimEnd() === "---") {
        return validate(parse(lines.join("\n"), { maxAliasCount: 0 }), folder);
      } else lines.push(line);
    }
    throw new Error("Missing SKILL.md frontmatter in " + folder);
  } finally {
    await handle.close();
  }
}

/** Inspect one directory level. Only the metadata is put in the initial prompt. */
export async function discoverSkills(
  directory: string,
  names?: readonly string[],
): Promise<Skill[]> {
  const skills: Skill[] = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort(
    (a, b) => a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory() || (names && !names.includes(entry.name)))
      continue;
    const root = await realpath(join(directory, entry.name));
    if (!(await readdir(root)).includes("SKILL.md")) continue;
    const meta = await header(await file(root, "SKILL.md"), entry.name);
    skills.push({
      ...meta,
      async read(path = "SKILL.md") {
        return readFile(await file(root, path), "utf8");
      },
    });
  }
  if (!names) return skills;
  return names.map((name) => {
    const skill = skills.find((s) => s.name === name);
    if (!skill) throw new Error("Unknown skill: " + name);
    return skill;
  });
}

export function skillTool(
  skills: readonly Skill[],
): Tool<{ name: string; path?: string }, string> {
  const selected = new Map(skills.map((skill) => [skill.name, skill]));
  if (!selected.size || selected.size !== skills.length)
    throw new Error("Select distinct skills");
  return {
    name: "read_skill",
    description:
      "Read SKILL.md for a relevant skill, then request relative text references as needed. Available skills:\n" +
      skills.map((s) => s.name + ": " + s.description).join("\n"),
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", enum: [...selected.keys()] },
        path: {
          type: "string",
          description: "Relative file path. Default SKILL.md",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    async execute({ name, path }, { signal }) {
      signal.throwIfAborted();
      const skill = typeof name === "string" && selected.get(name);
      if (!skill || (path !== undefined && typeof path !== "string"))
        throw new Error("Invalid skill request");
      return skill.read(path);
    },
  };
}
