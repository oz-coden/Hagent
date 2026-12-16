import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import semver from "semver";
import { internal } from "./version.mjs";
const core = "@hagent/core";
export function matrix(records) {
  const names = Object.keys(records).sort();
  const sorted = Object.fromEntries(
    names.map((n) => [
      n,
      records[n]
        .filter((p) => semver.valid(p.version) && !semver.prerelease(p.version))
        .sort((a, b) => semver.rcompare(a.version, b.version)),
    ]),
  );
  return sorted[core].map(({ version }) => {
    const resolve = (name, range, stack) => {
      if (stack.includes(name)) return null;
      for (const p of sorted[name] ?? []) {
        if (
          !semver.satisfies(p.version, range) ||
          (name === core && p.version !== version)
        )
          continue;
        const dependencies = internal(p).map(([n, r]) =>
          resolve(n, r, [...stack, name]),
        );
        if (dependencies.every(Boolean))
          return { name, version: p.version, dependencies };
      }
      return null;
    };
    const packages = names
      .filter((n) => n !== core)
      .map((name) => ({
        name,
        latest: sorted[name][0].version,
        match: resolve(name, "*", []),
      }));
    return { version, packages };
  });
}
const npm = (args, cwd = process.cwd()) =>
  execFileSync(
    process.execPath,
    [
      process.env.npm_execpath,
      ...args,
      "--registry=https://registry.npmjs.org/",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ],
    { cwd, encoding: "utf8" },
  );
function check(row, records) {
  const dir = mkdtempSync(join(tmpdir(), "hagent-matrix-"));
  try {
    const list = [
      { name: core, version: row.version },
      ...row.packages.flatMap((p) => (p.match ? [p.match] : [])),
    ];
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ private: true, type: "module" }),
    );
    npm(
      [
        "install",
        "--strict-peer-deps",
        "--prefer-offline",
        ...list.map((p) => p.name + "@" + p.version),
      ],
      dir,
    );
    const lock = JSON.parse(
      readFileSync(join(dir, "package-lock.json")),
    ).packages;
    for (const { name, version } of list) {
      const entry = lock["node_modules/" + name];
      assert.equal(entry.version, version);
      assert.ok(entry.integrity);
      assert.equal(
        entry.integrity,
        records[name].find((p) => p.version === version)["dist.integrity"],
      );
    }
    // Only certify a single shared Core. Nested packages may resolve other versions.
    function verifyTree(p, parent = "") {
      let path = parent;
      while (path && !lock[path + "/node_modules/" + p.name])
        path = path.split("/node_modules/").slice(0, -1).join("/node_modules/");
      const key = (path ? path + "/" : "") + "node_modules/" + p.name;
      assert.equal(lock[key]?.version, p.version, key);
      assert.equal(
        lock[key].integrity,
        records[p.name].find((item) => item.version === p.version)[
          "dist.integrity"
        ],
      );
      for (const dep of p.dependencies ?? []) verifyTree(dep, key);
    }
    for (const p of list) verifyTree(p);
    assert.ok(
      !Object.keys(lock).some((k) => k.endsWith("/node_modules/@hagent/core")),
      "Nested Core",
    );
    copyFileSync("scripts/packed.mjs", join(dir, "packed.mjs"));
    for (const { name } of list)
      execFileSync(process.execPath, ["packed.mjs", name.slice(8)], {
        cwd: dir,
      });
    row.checked = true;
    console.log("Verified npm set", row.version, list.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const records = {};
  for (const d of readdirSync("packages")) {
    const name = "@hagent/" + d;
    try {
      const data = JSON.parse(
        npm([
          "view",
          name + "@>=0.0.0",
          "version",
          "dependencies",
          "peerDependencies",
          "dist.integrity",
          "--json",
        ]),
      );
      records[name] = [data].flat();
    } catch (error) {
      // A workspace can precede its first npm release.
      if (!error.stdout || !/"code"\s*:\s*"E404"/.test(error.stdout))
        throw error;
      console.warn("Not on npm:", name);
    }
  }
  const rows = matrix(records);
  assert.ok(rows.length);
  for (const row of rows.slice(0, 2)) check(row, records);
  const dir = "artifacts/pages";
  mkdirSync(dir, { recursive: true });
  const json = JSON.stringify(
    { schema: 1, generatedAt: new Date().toISOString(), rows },
    null,
    2,
  );
  writeFileSync(join(dir, "compatibility.json"), json + "\n");
  const html = readFileSync("site/index.html", "utf8");
  writeFileSync(
    join(dir, "index.html"),
    html.replace("/*MATRIX*/", () => json.replaceAll("<", "\\u003c")),
  );
}
