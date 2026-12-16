import test from "node:test";
import assert from "node:assert/strict";
import { changes } from "../scripts/version.mjs";
import { deliver } from "../scripts/npm-release.mjs";
import { readFileSync, readdirSync } from "node:fs";
const workspace = new Map(
  readdirSync("packages").map((name) => {
    const p = JSON.parse(
      readFileSync("packages/" + name + "/package.json", "utf8"),
    );
    return [p.name, p];
  }),
);
const core = "@hagent/core";
const weather = "@hagent/tool-weather";
const fixture = new Map([
  [core, { name: core, version: "0.1.1" }],
  [
    weather,
    { name: weather, version: "0.1.1", dependencies: { [core]: "0.1.1" } },
  ],
]);
test("select one package without changing the input or bumping Core", () => {
  const [p] = changes(fixture, "patch", ["tool-weather", weather]);
  assert.equal(p.version, "0.1.2");
  assert.equal(p.peerDependencies[core], "^0.1.1");
  assert.equal(fixture.get(weather).version, "0.1.1");
  assert.equal(changes(fixture, "patch", ["core"]).length, 1);
});
test("reject empty, unknown, and ambiguous targets", () => {
  for (const args of [
    [],
    ["--dry-run"],
    ["typo"],
    ["--all", "core"],
    ["--dependents"],
  ])
    assert.throws(() => changes(fixture, "patch", args));
  assert.equal(changes(workspace, "patch", ["--all"]).length, workspace.size);
});
test("include transitive dependents once and retain independent versions", () => {
  const plan = changes(workspace, "minor", ["scheduler", "--dependents"]);
  const names = plan.map((p) => p.name);
  assert.equal(names.length, new Set(names).size);
  for (const n of ["scheduler", "turns", "interface-web", "interface-cli"])
    assert.ok(names.includes("@hagent/" + n));
  assert.ok(!names.includes(core));
});
test("reject unsupported Core peers and preserve compatible minimum versions", () => {
  const packages = new Map(fixture);
  packages.set(weather, changes(fixture, "patch", [weather])[0]);
  assert.throws(() => changes(packages, "minor", ["core"]), /compatibility/);
  const [, tool] = changes(packages, "minor", ["core", "--dependents"]);
  assert.equal(tool.peerDependencies[core], "^0.2.0");
  assert.equal(
    changes(packages, "patch", ["core", weather])[1].peerDependencies[core],
    "^0.1.1",
  );
});
test("registry preflight publishes only the new version in a mixed plan", async () => {
  const plan = [
    { name: core, version: "0.1.1", integrity: "core" },
    { name: weather, version: "0.1.2", integrity: "tool" },
  ];
  const sent = [];
  await deliver(
    plan,
    "publish",
    (name) => ({
      "dist-tags": { latest: "0.1.1" },
      versions: {
        "0.1.1": { dist: { integrity: name === core ? "core" : "old" } },
      },
    }),
    (p) => sent.push(p.name),
  );
  assert.deepEqual(sent, [weather]);
});
test("a patch cannot silently raise the minimum supported dependency", () => {
  const packages = structuredClone(fixture);
  packages.get(core).version = "0.2.0";
  assert.throws(
    () => changes(packages, "patch", ["--all"]),
    /compatibility review/,
  );
});
