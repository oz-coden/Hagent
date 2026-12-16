// Install real distribution archives away from workspace links.
import { execFileSync } from "node:child_process";
import {
  readFileSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = mkdtempSync(join(tmpdir(), "hargeness-consumer-"));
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
    const short = name.slice("@hargeness/".length);
    const manifest = JSON.parse(
      readFileSync("packages/" + short + "/package.json", "utf8"),
    );
    assert.equal(manifest.name, name);
    assert.equal(pack.version, packs[0].version);
    const result = new Set([join(root, pack.filename)]);
    for (const [dep, version] of Object.entries(manifest.dependencies ?? {})) {
      if (!dep.startsWith("@hargeness/")) continue;
      assert.equal(
        version,
        byName.get(dep)?.version,
        name + " dependency: " + dep,
      );
      for (const path of dependencies(dep, visiting)) result.add(path);
    }
    visiting.delete(name);
    archives.set(name, result);
    return result;
  }
  let extension;
  for (const pack of packs) {
    const name = pack.name.slice("@hargeness/".length);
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
} finally {
  rmSync(root, { recursive: true, force: true });
}
