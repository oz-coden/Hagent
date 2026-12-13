import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
const manifest = JSON.parse(readFileSync("artifacts/manifest.json", "utf8"));
assert.equal(
  manifest.commit,
  execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
);
const packages = manifest.packages;
const locked = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
for (const p of packages) {
  assert.match(p.file, /^[\w.-]+\.tgz$/);
  const bytes = readFileSync("artifacts/" + p.file);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), p.sha256);
  assert.equal(
    "sha512-" + createHash("sha512").update(bytes).digest("base64"),
    p.integrity,
  );
}
const core = packages.find((p) => p.name === "hargeness"),
  extensions = packages.filter((p) => p !== core);
for (const group of [
  [core],
  ...extensions.map((p) => [
    ...packages.filter((dep) => Object.hasOwn(p.dependencies, dep.name)),
    p,
  ]),
  packages,
]) {
  const cwd = mkdtempSync(join(tmpdir(), "consumer-"));
  const run = (...args) =>
    execFileSync(process.execPath, args, { cwd, stdio: "inherit" });
  try {
    const dependencies = Object.fromEntries(
      group.map((p) => [
        p.name,
        "file:" + resolve("artifacts", p.file).replaceAll("\\", "/"),
      ]),
    );
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ private: true, type: "module", dependencies }),
    );
    // Reuse only the pinned third-party closure. npm ci has already
    // cached these tarballs, even on a runner with no registry metadata.
    const entries = { "": { dependencies } };
    for (const [path, pkg] of Object.entries(locked)) {
      if (path.startsWith("node_modules/") && !pkg.link && !pkg.dev)
        entries[path] = pkg;
    }
    for (const p of group)
      entries["node_modules/" + p.name] = {
        version: p.version,
        resolved: dependencies[p.name],
        integrity: p.integrity,
        dependencies: p.dependencies,
      };
    writeFileSync(
      join(cwd, "package-lock.json"),
      JSON.stringify({ lockfileVersion: 3, packages: entries }),
    );
    run(
      process.env.npm_execpath,
      "ci",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
    );
    const lock = JSON.parse(
      readFileSync(join(cwd, "package-lock.json"), "utf8"),
    );
    for (const p of group) {
      assert.equal(
        lock.packages["node_modules/" + p.name].integrity,
        p.integrity,
      );
      const installed = JSON.parse(
        readFileSync(join(cwd, "node_modules", p.name, "package.json"), "utf8"),
      );
      assert.equal(installed.name, p.name);
      assert.equal(installed.version, p.version);
      assert.deepEqual(installed.dependencies, p.dependencies);
    }
    const names = group.map((p) => p.name);
    run(
      "--input-type=commonjs",
      "-e",
      `(async()=>{
 for(const name of ${JSON.stringify(names)}){
 await import(name)
 await require('node:assert/strict').rejects(import(name+'/dist/index.js'),{code:'ERR_PACKAGE_PATH_NOT_EXPORTED'})
 }
 })().catch(e=>{console.error(e);process.exitCode=1})`,
    );
    if (group.length === packages.length) {
      writeFileSync(join(cwd, "example.ts"), readFileSync("tests/consumer.ts"));
      run(
        resolve("node_modules/typescript/bin/tsc"),
        "--target",
        "es2023",
        "--module",
        "nodenext",
        "--strict",
        "--noEmit",
        "example.ts",
      );
      run("example.ts");
    }
    console.log("Installed", names.join(", "));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
