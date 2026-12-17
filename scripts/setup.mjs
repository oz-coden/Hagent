// Node's built-in TypeScript support makes --help and --dry-run usable before npm ci.
import { create } from "../packages/create/src/index.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function npm(args, json = false) {
  return execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
    encoding: "utf8",
    stdio: json ? ["ignore", "pipe", "inherit"] : "inherit",
  });
}
async function prepare(directory, dependencies) {
  if (!existsSync("node_modules/typescript/bin/tsc"))
    npm(["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
  npm(["run", "build"]);
  const { internal } = await import("./version.mjs");
  const { default: semver } = await import("semver");
  const selected = new Set();
  function include(name, range, required) {
    const p = JSON.parse(
      readFileSync(
        join("packages", name.slice("@hagent/".length), "package.json"),
        "utf8",
      ),
    );
    if (!semver.satisfies(p.version, range)) {
      if (required) throw Error("Incompatible workspace: " + name);
      return; // legacy pinned dependencies are installed from npm
    }
    if (selected.has(name)) return;
    selected.add(name);
    for (const [dep, version] of internal(p))
      include(dep, version, !!p.peerDependencies?.[dep]);
  }
  for (const [name, range] of Object.entries(dependencies))
    include(name, range, true);
  const vendor = join(directory, "vendor");
  mkdirSync(vendor);
  const packed = JSON.parse(
    npm(
      [
        "pack",
        "--json",
        "--ignore-scripts",
        "--pack-destination",
        vendor,
        ...[...selected].map((name) => "--workspace=" + name),
      ],
      true,
    ),
  );
  for (const { name, filename } of packed)
    dependencies[name] = "file:vendor/" + filename;
  if (packed.length !== selected.size)
    throw Error("Incomplete local package set");
}

create(process.argv.slice(2), prepare).catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
