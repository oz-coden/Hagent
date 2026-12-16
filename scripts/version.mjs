import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import semver from "semver";

export const internal = (p) =>
  Object.entries({ ...p.dependencies, ...p.peerDependencies }).filter(
    ([name]) => name.startsWith("@hagent/"),
  );
export function changes(packages, level, args) {
  assert.ok(
    ["patch", "minor", "major"].includes(level),
    "Expected patch, minor or major",
  );
  const next = structuredClone(packages);
  const names = args.filter(
    (n) => !["--all", "--dependents", "--dry-run"].includes(n),
  );
  const all = args.includes("--all");
  assert.ok(all ? !names.length : names.length, "Specify names or --all");
  const selected = new Set(
    all
      ? next.keys()
      : names.map((n) => (n.startsWith("@hagent/") ? n : "@hagent/" + n)),
  );
  for (const name of selected)
    assert.ok(next.has(name), "Unknown workspace: " + name);
  if (args.includes("--dependents")) {
    for (const name of selected)
      for (const p of next.values())
        if (internal(p).some(([dep]) => dep === name)) selected.add(p.name);
  }
  for (const name of selected) {
    const p = next.get(name);
    p.version = semver.inc(p.version, level);
    assert.ok(p.version, name);
  }
  for (const p of next.values()) {
    for (const [name, old] of internal(p)) {
      const version = next.get(name)?.version;
      assert.ok(version, "Missing dependency: " + name);
      const peer = p.peerDependencies?.[name];
      if (!selected.has(p.name)) {
        // Older archives may still install their own exact dependency.
        assert.ok(
          !peer || semver.satisfies(version, old),
          p.name +
            " requires " +
            name +
            " " +
            old +
            "; review compatibility or include dependents",
        );
        continue;
      }
      let range = semver.valid(old) ? "^" + old : old;
      if (!semver.satisfies(version, range)) {
        assert.ok(
          level !== "patch" && selected.has(name),
          p.name + " needs an explicit compatibility review for " + name,
        );
        range = "^" + version;
      }
      if (name === "@hagent/core") {
        delete p.dependencies?.[name];
        if (p.dependencies && !Object.keys(p.dependencies).length)
          delete p.dependencies;
        (p.peerDependencies ??= {})[name] = range;
      } else (peer ? p.peerDependencies : p.dependencies)[name] = range;
    }
  }
  return [...selected].map((name) => next.get(name));
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [level, ...args] = process.argv.slice(2);
  const file = (name) => "packages/" + name.slice(8) + "/package.json";
  const packages = new Map(
    readdirSync("packages").map((d) => {
      const name = "@hagent/" + d,
        p = JSON.parse(readFileSync(file(name), "utf8"));
      assert.equal(p.name, name);
      return [name, p];
    }),
  );
  const plan = changes(packages, level, args);
  for (const p of plan)
    console.log(
      p.name,
      packages.get(p.name).version,
      "->",
      p.version,
      Object.fromEntries(internal(p)),
    );
  if (!args.includes("--dry-run")) {
    const originals = new Map(
      [...plan.map((p) => file(p.name)), "package-lock.json"].map((path) => [
        path,
        readFileSync(path),
      ]),
    );
    try {
      for (const p of plan)
        writeFileSync(file(p.name), JSON.stringify(p, null, 2) + "\n");
      execFileSync(
        process.execPath,
        [
          process.env.npm_execpath,
          "install",
          "--package-lock-only",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
        ],
        { stdio: "inherit" },
      );
    } catch (e) {
      for (const [path, data] of originals) writeFileSync(path, data);
      throw e;
    }
  }
}
