import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../packages/", import.meta.url));
test("workspace imports use declared package roots and independent modules stay standalone", () => {
  const standalone = new Set([
    "core",
    "scheduler",
    "storage-sqlite",
    "cache",
    "scope",
    "identity",
    "instructions",
    "metrics",
    "fallback",
  ]);
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const declared = Object.keys({
      ...pkg.dependencies,
      ...pkg.peerDependencies,
    }).filter((id) => id.startsWith("@hagent/"));
    const used = new Set();
    for (const file of readdirSync(join(dir, "src"), { recursive: true })) {
      if (!file.endsWith(".ts")) continue;
      const source = readFileSync(join(dir, "src", file), "utf8");
      for (const { fileName: id } of ts.preProcessFile(source, true, true)
        .importedFiles) {
        if (id.startsWith(".")) {
          assert.ok(
            join(dir, "src", file, "..", id).startsWith(join(dir, "src") + sep),
            name + " crosses its source boundary: " + id,
          );
        }
        if (!id.startsWith("@hagent/")) continue;
        assert.match(id, /^@hagent\/[^/]+$/);
        used.add(id);
      }
    }
    assert.deepEqual(used, new Set(declared), name);
    if (standalone.has(name)) assert.equal(used.size, 0, name);
  }
});
