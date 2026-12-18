import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { workerPath } from "@hagent/sandbox-quickjs";

function run(code, limits = {}) {
  const child = spawnSync(process.execPath, [workerPath(), JSON.stringify(limits)], {
    input: JSON.stringify({ code }) + "\n", encoding: "utf8", timeout: 10000,
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}
test("QuickJS returns bounded diagnostics without guest messages", () => {
  for (const [source, code, limits] of [
    ["const = 1", "SYNTAX_ERROR"],
    ["throw Error('private')", "RUNTIME_ERROR"],
    ["for (;;) {}", "TIMEOUT", {cpuMs:100}],
    ["'x'.repeat(5000)", "OUTPUT_LIMIT"],
    ["console.log('abcdef')", "OUTPUT_LIMIT", {logBytes:5}],
    ["123n", "SERIALIZATION_ERROR"],
  ]) {
    const result=run(source,limits);
    assert.equal(result.ok,false);
    assert.equal(result.code,code);
    assert.doesNotMatch(JSON.stringify(result),/private|Host:|file:/);
  }
  assert.equal(run("String(123n)").result, "123");
});
