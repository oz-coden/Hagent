import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { starter } from "@hagent/create";

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "hagent starter "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
function run(cwd, ...args) {
  return spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    timeout: 12000,
    env: { PATH: process.env.PATH },
  });
}
const cli = resolve("packages/create/dist/cli.js");

test("starter validates the plan before writing and refuses existing destinations", (t) => {
  const root = fixture(t);
  const path = join(root, "my-agent");
  for (const args of [
    ["--help"],
    ["--dry-run"],
    ["--provider", "constructor"],
    ["--interface", "__proto__"],
    ["one", "two"],
    ["--api-key", "dummy"],
  ]) {
    const result = run(root, cli, ...args);
    assert.equal(
      result.status,
      args[0] === "--help" || args[0] === "--dry-run" ? 0 : 1,
    );
    assert.ok(!existsSync(path));
  }
  assert.equal(run(root, cli, "--no-install").status, 0);
  assert.ok(!existsSync(join(path, "node_modules")));
  writeFileSync(join(path, "app.mjs"), "keep");
  assert.equal(run(root, cli, "--no-install").status, 1);
  assert.equal(readFileSync(join(path, "app.mjs"), "utf8"), "keep");
});

test("all starters load without sending prompts, and demo command lines work", (t) => {
  const root = fixture(t);
  symlinkSync(resolve("node_modules"), join(root, "node_modules"), "junction");
  for (const ui of ["web", "cli", "direct"])
    for (const provider of ["demo", "openai", "gemini", "openrouter"]) {
      const name = ui + "-" + provider;
      const cwd = join(root, name);
      const generated = run(
        root,
        cli,
        name,
        "--interface",
        ui,
        "--provider",
        provider,
        "--no-install",
      );
      assert.equal(generated.status, 0, generated.stderr);
      const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
      assert.deepEqual(
        pkg.dependencies,
        starter({ interface: ui, provider }).dependencies,
      );
      assert.equal(
        Object.keys(pkg.dependencies).length,
        1 + Number(ui !== "direct") + Number(provider !== "demo"),
      );
      assert.ok(!existsSync(join(cwd, ".env")));
      const doctor = pkg.scripts.doctor.split(" ").slice(1);
      if (provider !== "demo") {
        assert.equal(run(cwd, ...doctor).status, 1);
        const env = readFileSync(join(cwd, ".env.example"), "utf8").replaceAll(
          "=\n",
          "=fixture-only\n",
        );
        writeFileSync(join(cwd, ".env"), env);
        if (ui !== "web")
          assert.equal(run(cwd, ...doctor.slice(0, -1)).status, 1);
      } else if (ui !== "web") {
        const demo = run(cwd, "app.mjs", "こんにちは");
        assert.equal(demo.status, 0, demo.stderr);
        assert.match(demo.stdout, /Demo: こんにちは/);
      }
      const check = run(cwd, ...doctor);
      assert.equal(check.status, 0, check.stderr);
      assert.doesNotMatch(check.stdout + check.stderr, /fixture-only/);
    }
});
