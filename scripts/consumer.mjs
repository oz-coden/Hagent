// Install real distribution archives away from workspace links.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    for (const path of ["dist/index.js", "dist/index.d.ts", "LICENSE"])
      assert.ok(
        pack.files.some((f) => f.path === path),
        pack.name + " missing " + path,
      );
  }
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  npm(
    ["install", "--prefer-offline", ...packs.map((p) => "./" + p.filename)],
    root,
  );
  const imports = packs.map((p) => 'import "' + p.name + '";').join("\n");
  writeFileSync(join(root, "all.mjs"), imports);
  execFileSync(process.execPath, ["all.mjs"], { cwd: root });
  copyFileSync("examples/direct.mjs", join(root, "direct.mjs"));
  assert.equal(
    execFileSync(process.execPath, ["direct.mjs"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
    "HELLO",
  );
  console.log("Verified packed ESM imports and direct run");
} finally {
  rmSync(root, { recursive: true, force: true });
}
