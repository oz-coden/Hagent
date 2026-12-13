// Run only on the dedicated development CI worker with a local Docker engine.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { dockerRunner } from "../packages/tool-workspace/dist/docker.js";

const run = dockerRunner(process.env.HARGENESS_IMAGE);
const list = () =>
  execFileSync(
    "/usr/bin/docker",
    [
      "ps",
      "--all",
      "--filter",
      "name=^/hargeness-",
      "--format",
      "{{.ID}} {{.State}}",
    ],
    { encoding: "utf8" },
  ).trim();
const initial = list();
const stop = new AbortController();
const job = run(
  new Map(),
  { exe: "/bin/sh", args: ["-c", "sleep 30 & wait"], cwd: "." },
  stop.signal,
  async () => {},
);
const stopped = assert.rejects(job, /interrupted/);
try {
  for (let i = 0; i < 60 && list() === initial; i++) await delay(100);
  for (let i = 0; i < 60 && !list().includes(" running"); i++) await delay(100);
  assert.ok(list().includes(" running"));
} finally {
  stop.abort();
  await stopped;
}
assert.equal(list(), initial);
console.log("Container cancellation OK: process group removed");
