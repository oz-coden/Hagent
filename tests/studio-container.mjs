// Dedicated Ubuntu CI only. Both cases use Studio's normal DB and runner.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fixture, submission } from "./studio-fixture.mjs";
import { openProject } from "../apps/studio/service.mjs";
import { exercise } from "../apps/studio/exercise.mjs";
import { calls, call, ok } from "./fixture.mjs";

async function launch(p, state, request) {
  const synthetic = {
    ...exercise,
    async request(q) {
      return q.messages.at(-1).role === "tool"
        ? ok
        : calls(
            call(
              "sleep",
              "command",
              JSON.stringify({
                profile: "node",
                args: ["-e", "setTimeout(()=>{}, 90000)"],
                step: 1,
              }),
            ),
          );
    },
  };
  const project = await openProject(p, state, { synthetic });
  await project.submit(request);
  return project;
}
async function exerciseStop(crash) {
  const f = fixture(true);
  const dir = join(f.state, f.p.id);
  const key = createHash("sha256").update(dir).digest("hex");
  const docker = (...args) =>
    execFileSync("/usr/bin/docker", args, {
      encoding: "utf8",
      timeout: 15000,
    }).trim();
  const container = (all = false) =>
    docker(
      "ps",
      all ? "-aq" : "-q",
      "--no-trunc",
      "--filter",
      "label=studio=" + key,
      "--filter",
      "name=^/studio-" + key.slice(0, 32) + "$",
    );
  const r = submission("run a long command");
  let child, h;
  try {
    if (crash) {
      child = fork(new URL(import.meta.url), ["--worker"]);
      child.send([f.p, f.state, r]);
    } else h = await launch(f.p, f.state, r);
    for (let i = 0; i < 120 && !container(); i++) await wait(150);
    assert.match(container(), /^[a-f0-9]{64}$/);
    if (crash) {
      const stopped = once(child, "exit");
      child.kill("SIGKILL");
      await stopped;
      child = undefined;
    } else {
      h.cancel(r);
      await h.close();
      h = undefined;
      assert.equal(container(true), "");
    }
    h = await openProject(f.p, f.state);
    assert.equal(container(true), "");
    assert.equal(
      readdirSync(dir).some((n) => n.startsWith("stage-")),
      false,
    );
    const view = await h.snapshot(r);
    assert.equal(view.blocked, true);
    assert.equal(view.usage.attempts, 1);
    const d = await h.detail(r);
    assert.equal(d.operationDetails[0].label, "command node");
    assert.equal(d.operationDetails[0].state, "unknown");
    assert.equal(d.patchAvailable, false);
    assert.equal((await h.submit(r)).run, d.run);
    await assert.rejects(h.submit(submission("new")), { status: 409 });
    assert.equal(container(true), "");
    console.log(
      "Studio cleanup OK",
      crash ? "abrupt restart" : "cancel",
      d.status,
    );
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const done = once(child, "exit");
      child.kill("SIGKILL");
      await done;
    }
    await h?.close();
    const id = container(true);
    if (id) docker("rm", "-f", id);
    await f.clean();
  }
}
if (process.argv.includes("--worker")) {
  const [args] = await once(process, "message");
  await launch(...args);
} else {
  await exerciseStop(false);
  await exerciseStop(true);
}
