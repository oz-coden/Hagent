import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, resolve, relative, isAbsolute, sep } from "node:path";
import test from "node:test";
import ts from "typescript";
import { matrix } from "../scripts/compatibility.mjs";

const read = (file) => readFileSync(file, "utf8");
const manifests = new Map(
  globSync("packages/*/package.json").map((file) => {
    const pkg = JSON.parse(read(file));
    return [pkg.name, { pkg, root: dirname(file) }];
  }),
);

test("workspace imports use declared public entry points and Core remains standalone", () => {
  const edges = new Map();
  for (const [name, { pkg, root }] of manifests) {
    const deps = Object.keys({
      ...pkg.dependencies,
      ...pkg.peerDependencies,
    }).filter((key) => key.startsWith("@hagent/"));
    edges.set(name, deps);
    if (name === "@hagent/core") assert.deepEqual(deps, []);
    for (const dep of deps)
      assert.ok(manifests.has(dep), name + " missing " + dep);
    for (const path of globSync("src/**/*.ts", { cwd: root })) {
      const file = resolve(root, path);
      const tree = ts.createSourceFile(
        file,
        read(file),
        ts.ScriptTarget.Latest,
        true,
      );
      function visit(node) {
        let spec;
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
          spec = node.moduleSpecifier;
        if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword
        )
          spec = node.arguments[0];
        if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
          spec = node.argument.literal;
        if (spec && ts.isStringLiteralLike(spec)) {
          const key = spec.text;
          if (key.startsWith("@hagent/"))
            assert.ok(deps.includes(key), file + " undeclared import " + key);
          if (key.startsWith(".")) {
            const rel = relative(root, resolve(dirname(file), key));
            assert.ok(
              !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep),
              file + " outside package " + key,
            );
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(tree);
    }
  }
  const seen = new Set();
  function check(name, path) {
    assert.ok(
      !path.includes(name),
      "Dependency cycle: " + [...path, name].join(" -> "),
    );
    if (seen.has(name)) return;
    for (const dep of edges.get(name)) check(dep, [...path, name]);
    seen.add(name);
  }
  for (const name of edges.keys()) check(name, []);
});

test("documentation links resolve and examples import available runtime exports", async () => {
  const guide = read("docs/getting-started.md");
  const links = new Set(
    Array.from(guide.matchAll(/\]\(([^)\s]+)\)/g), ([, url]) =>
      resolve("docs", url.split("#")[0]),
    ),
  );
  for (const { root } of manifests.values())
    assert.ok(
      links.has(resolve(root)) || links.has(resolve(root, "README.md")),
      "Missing package in guide: " + root,
    );
  for (const file of globSync([
    "*.md",
    "docs/**/*.md",
    "packages/*/*.md",
    "examples/**/*.md",
  ])) {
    const doc = read(file);
    for (const [, url] of doc.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:|^#/i.test(url)) continue;
      assert.ok(
        existsSync(resolve(dirname(file), url.split("#")[0])),
        file + " broken link " + url,
      );
    }
    for (const [, code] of doc.matchAll(
      /^```(?:js|ts|javascript|typescript)\s*\n([\s\S]*?)^```/gm,
    )) {
      const tree = ts.createSourceFile(
        "example.ts",
        code,
        ts.ScriptTarget.Latest,
        true,
      );
      assert.equal(tree.parseDiagnostics.length, 0, file + " invalid example");
      for (const stmt of tree.statements) {
        if (!ts.isImportDeclaration(stmt) || stmt.importClause?.isTypeOnly)
          continue;
        const name = stmt.moduleSpecifier.text;
        if (!name.startsWith("@hagent/")) continue;
        assert.ok(manifests.has(name), file + " unknown package " + name);
        const api = await import(name);
        for (const binding of stmt.importClause?.namedBindings?.elements ??
          []) {
          const key = binding.propertyName?.text ?? binding.name.text;
          if (!binding.isTypeOnly)
            assert.ok(
              Object.hasOwn(api, key),
              file + " missing " + name + " export " + key,
            );
        }
      }
    }
  }
});

test("all current packages can be selected with one shared Core", () => {
  const records = Object.fromEntries(
    Array.from(manifests, ([name, { pkg }]) => {
      assert.ok(!pkg.dependencies?.["@hagent/core"], name + " must use a Core peer");
      return [name, [pkg]];
    }),
  );
  const [row] = matrix(records);
  for (const entry of row.packages)
    assert.ok(entry.match, entry.name + " incompatible with Core " + row.version);
});
