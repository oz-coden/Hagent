// Install real distribution archives away from workspace links.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, copyFileSync } from "node:fs";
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
  const archive = (name) =>
    join(root, packs.find((p) => p.name === "@hargeness/" + name).filename);
  let extension;
  for (const name of [
    "tool-web-search",
    "tool-weather",
    "sandbox",
    "tool-web-fetch",
    "cache",
    "fallback",
    "scheduler",
    "turns",
    "interface-discord",
    "interface-cli",
    "interface-web",
    "storage-sqlite",
    "accounting",
    "memory",
  ]) {
    const cwd = mkdtempSync(join(root, "isolated-"));
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ private: true, type: "module" }),
    );
    const files = ["cache", "fallback", "scheduler", "storage-sqlite"].includes(
      name,
    )
      ? [archive(name)]
      : [
          archive("core"),
          ...(["turns", "interface-cli", "interface-web"].includes(name)
            ? [archive("scheduler")]
            : []),
          ...(["interface-cli", "interface-web"].includes(name)
            ? [archive("turns")]
            : []),
          archive(name),
        ];
    npm(["install", "--prefer-offline", ...files], cwd);
    if (name === "tool-weather") {
      extension = join(cwd, "external-tool.mjs");
      copyFileSync("scripts/external-tool.mjs", extension);
    }
    copyFileSync("scripts/packed.mjs", join(cwd, "packed.mjs"));
    execFileSync(process.execPath, ["packed.mjs", name], {
      cwd,
      stdio: "inherit",
    });
  }
  console.log("Verified fourteen isolated extension installs");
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
