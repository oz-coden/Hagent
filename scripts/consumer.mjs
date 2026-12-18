// Install real distribution archives away from workspace links.
import { execFileSync } from "node:child_process";
import {
  readFileSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

import semver from "semver";
import { internal } from "./version.mjs";
const root = mkdtempSync(join(tmpdir(), "hagent-consumer-"));
const npm = (args, cwd) =>
  execFileSync(
    process.execPath,
    [
      process.env.npm_execpath,
      ...args,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ],
    { cwd, encoding: "utf8" },
  );
try {
  const packs = JSON.parse(
    npm(
      ["pack", "--workspaces", "--json", "--pack-destination", root],
      process.cwd(),
    ),
  );
  for (const pack of packs) {
    for (const path of [
      "dist/index.js",
      "dist/index.d.ts",
      "LICENSE",
      "README.md",
    ])
      assert.ok(
        pack.files.some((f) => f.path === path),
        pack.name + " missing " + path,
      );
  }
  // Run before installing the combined set, so missing dependencies cannot
  // resolve through an ancestor node_modules directory.
  const byName = new Map(packs.map((pack) => [pack.name, pack]));
  const archives = new Map();
  function dependencies(name, visiting = new Set()) {
    if (archives.has(name)) return archives.get(name);
    assert.ok(!visiting.has(name), "Cyclic workspace dependency: " + name);
    visiting.add(name);
    const pack = byName.get(name);
    assert.ok(pack, "Missing workspace: " + name);
    const short = name.slice("@hagent/".length);
    const manifest = JSON.parse(
      readFileSync("packages/" + short + "/package.json", "utf8"),
    );
    assert.equal(manifest.name, name);
    assert.equal(pack.version, manifest.version);
    const result = new Set([join(root, pack.filename)]);
    for (const [dep, range] of internal(manifest)) {
      const target = byName.get(dep);
      assert.ok(target, "Unknown dependency: " + dep);
      if (!semver.satisfies(target.version, range)) {
        assert.ok(
          !manifest.peerDependencies?.[dep] &&
            semver.valid(range) &&
            semver.lt(range, target.version),
          name + " incompatible dependency: " + dep,
        );
        // A legacy exact dependency is resolved from npm, not the workspace.
        continue;
      }
      for (const path of dependencies(dep, visiting)) result.add(path);
    }
    visiting.delete(name);
    archives.set(name, result);
    return result;
  }
  let extension;
  for (const pack of packs) {
    const name = pack.name.slice("@hagent/".length);
    const cwd = mkdtempSync(join(root, "isolated-"));
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ private: true, type: "module" }),
    );
    const files = dependencies(pack.name);
    npm(["install", "--prefer-offline", ...files], cwd);
    if (name === "core") {
      extension = join(cwd, "external-tool.mjs");
      copyFileSync("scripts/external-tool.mjs", extension);
    }
    copyFileSync("scripts/packed.mjs", join(cwd, "packed.mjs"));
    execFileSync(process.execPath, ["packed.mjs", name], {
      cwd,
      stdio: "inherit",
    });
  }
  console.log("Verified", packs.length, "isolated package installs");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  npm(
    ["install", "--prefer-offline", ...packs.map((p) => "./" + p.filename)],
    root,
  );
  const installed = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")).packages;
  const cores = Object.keys(installed).filter((path) =>
    path.endsWith("node_modules/@hagent/core"),
  );
  assert.deepEqual(cores, ["node_modules/@hagent/core"]);
  assert.equal(installed[cores[0]].version, byName.get("@hagent/core").version);
  console.log("Verified one shared Core across the combined package set");
  copyFileSync("scripts/external-host.mjs", join(root, "external-host.mjs"));
  execFileSync(process.execPath, ["external-host.mjs", extension], {
    cwd: root,
    stdio: "inherit",
  });
  const imports = packs.map((p) => 'import "' + p.name + '";').join("\n");
  writeFileSync(join(root, "all.mjs"), imports);
  execFileSync(process.execPath, ["all.mjs"], { cwd: root });
  copyFileSync("scripts/consumer.ts", join(root, "consumer.ts"));
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        strict: true,
        types: [],
        noEmit: true,
        skipLibCheck: false,
      },
    }),
  );
  execFileSync(
    process.execPath,
    [fileURLToPath(import.meta.resolve("typescript/bin/tsc"))],
    {
      cwd: root,
      stdio: "inherit",
    },
  );
  copyFileSync("examples/direct.mjs", join(root, "direct.mjs"));
  assert.equal(
    execFileSync(process.execPath, ["direct.mjs"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
    "HELLO",
  );
  console.log(
    "Verified packed ESM imports, external TypeScript types and direct run",
  );
  if (process.argv.includes("--release")) {
    const plan = [];
    // dependencies() inserts dependencies before each dependent.
    for (const name of archives.keys()) {
      const { filename, version, integrity, files } = byName.get(name);
      const assets = new Set(
        name === "@hagent/interface-web"
          ? [
              "public/app.css",
              "public/app.js",
              "public/workspace.js",
              "public/commands.js",
              "public/markdown.js",
              "public/memories.js",
              "public/reports.js",
              "public/index.html",
              "public/admin.css",
              "public/admin.js",
              "public/admin.html",
            ]
          : [],
      );
      for (const { path } of files) {
        if (assets.delete(path)) continue;
        assert.match(
          path,
          /^(?:LICENSE|README\.md|package\.json|dist\/[\w.-]+\.(?:js|d\.ts))$/,
        );
      }
      assert.equal(assets.size, 0, "Missing web assets");
      const result = JSON.parse(
        npm(
          [
            "publish",
            "./" + filename,
            "--dry-run",
            "--cache",
            join(root, "publish-cache"),
            "--offline",
            "--access=public",
            "--json",
          ],
          root,
        ),
      );
      const preview = result[name] ?? result;
      assert.equal(preview.name, name);
      assert.equal(preview.version, version);
      assert.equal(preview.integrity, integrity);
      plan.push({ name, version, filename, integrity });
    }
    assert.equal(plan.length, packs.length);
    mkdirSync("artifacts", { recursive: true });
    const output = mkdtempSync(
      join(
        "artifacts",
        "npm-" + JSON.parse(readFileSync("package.json", "utf8")).version + "-",
      ),
    );
    for (const { filename } of plan)
      copyFileSync(join(root, filename), join(output, filename));
    writeFileSync(
      join(output, "plan.json"),
      JSON.stringify(plan, null, 2) + "\n",
    );
    console.log("Verified npm publish dry runs and saved archives in", output);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
