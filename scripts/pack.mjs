import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";

mkdirSync("artifacts", { recursive: true });
const packages = [];
const exec = (cmd, ...args) =>
  execFileSync(cmd, args, { encoding: "utf8" }).trim();
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const roots = readdirSync("packages").map((name) => "packages/" + name);
const version = read("packages/core/package.json").version;
for (const root of roots) {
  const p = read(root + "/package.json");
  assert.equal(p.version, version);
  assert.equal(p.license, "MIT");
  assert.equal(p.scripts, undefined);
  assert.equal(p.type, "module");
  assert.deepEqual(p.exports, {
    ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
  });
  const core = root === "packages/core";
  assert.equal(p.name, core ? "hargeness" : "@hargeness/" + root.split("/")[1]);
  if (!core)
    assert.deepEqual(p.dependencies, {
      hargeness: version,
      ...(p.name === "@hargeness/storage-sqlite" && {
        "@hargeness/service-runtime": version,
      }),
    });
  else
    assert.ok(
      Object.values(p.dependencies).every((v) => /^\d+\.\d+\.\d+$/.test(v)),
    );
  const [pack] = JSON.parse(
    exec(
      process.execPath,
      process.env.npm_execpath,
      "pack",
      "./" + root,
      "--pack-destination",
      "artifacts",
      "--json",
      "--ignore-scripts",
      "--offline",
    ),
  );
  const path = "artifacts/" + pack.filename;
  const names = pack.files.map((f) => f.path);
  for (const file of names)
    assert.ok(
      (p.name === "@hargeness/tool-workspace" && file === "import.py") ||
        /^(?:package.json|README.md|LICENSE|dist\/[\w-]+(?:\.d\.ts|\.js)|public\/(?:index\.html|app\.js|style\.css))$/.test(
          file,
        ),
      file,
    );
  for (const file of ["dist/index.d.ts", "dist/index.js", "README.md"])
    assert.ok(names.includes(file));
  assert.deepEqual(
    JSON.parse(exec("tar", "-xOf", path, "package/package.json")),
    p,
  );
  assert.equal(
    exec("tar", "-xOf", path, "package/LICENSE"),
    readFileSync("LICENSE", "utf8").trim(),
  );
  const bytes = readFileSync(path);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const integrity =
    "sha512-" + createHash("sha512").update(bytes).digest("base64");
  assert.equal(integrity, pack.integrity);
  packages.push({
    name: p.name,
    version,
    dependencies: p.dependencies,
    file: pack.filename,
    sha256,
    integrity,
  });
}
const manifest = {
  commit: exec("git", "rev-parse", "HEAD"),
  tree: exec("git", "rev-parse", "HEAD^{tree}"),
  node: process.version,
  npm: exec(process.execPath, process.env.npm_execpath, "-v"),
  run: process.env.GITHUB_RUN_ID,
  attempt: process.env.GITHUB_RUN_ATTEMPT,
  packages,
};
const body = JSON.stringify(manifest, null, 2) + "\n";
writeFileSync("artifacts/manifest.json", body);
console.log(
  "Manifest SHA-256",
  createHash("sha256").update(body).digest("hex"),
);
