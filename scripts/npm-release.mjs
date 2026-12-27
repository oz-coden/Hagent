import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";

import {
  registry,
  registrations,
  reservedForRelease,
} from "./npm-registration.mjs";

const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function compare(a, b) {
  assert.match(a, stable);
  const parts = b.split(".");
  for (const [i, n] of a.split(".").entries()) {
    const diff = BigInt(n) - BigInt(parts[i]);
    if (diff) return diff > 0n ? 1 : -1;
  }
  return 0;
}
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
function digest(file) {
  return (
    "sha512-" + createHash("sha512").update(readFileSync(file)).digest("base64")
  );
}
export function validate(dir, tag, mode) {
  const plan = json(join(dir, "plan.json"));
  const expected = new Map(
    readdirSync("packages").map((d) => {
      const pkg = json(join("packages", d, "package.json"));
      assert.equal(pkg.name, "@hagent/" + d);
      return [pkg.name, pkg];
    }),
  );
  assert.ok(["publish", "stage", "check"].includes(mode));
  assert.equal(tag, "v" + json("package.json").version);
  assert.equal(plan.length, expected.size);
  assert.ok(plan.length);
  for (const { name, filename, version, integrity } of plan) {
    const pkg = expected.get(name);
    assert.ok(pkg && !pkg.private, name);
    assert.match(version, stable);
    assert.equal(pkg.version, version);

    assert.ok(compare(version, "0.1.0") >= 0);
    assert.equal(
      filename,
      "hagent-" + name.split("/")[1] + "-" + version + ".tgz",
    );
    assert.equal(digest(join(dir, filename)), integrity);
    for (const [key, v] of Object.entries({
      ...pkg.dependencies,
      ...pkg.peerDependencies,
    })) {
      if (!key.startsWith("@hagent/")) continue;
      if (
        stable.test(v) &&
        expected.has(key) &&
        compare(v, expected.get(key).version) < 0 &&
        !pkg.peerDependencies?.[key]
      )
        continue;
      assert.ok(!expected.has(key), "Dependency out of order: " + key);
    }
    expected.delete(name);
  }
  for (const target of registrations(tag)) {
    const pack = plan.find((entry) => entry.name === target.name);
    assert(
      pack?.version === target.version && pack.integrity === target.integrity,
      "Review the first release archive for " + target.name,
    );
  }
  return plan;
}
async function lookup(name) {
  const response = await fetch(registry + name.replace("/", "%2f"), {
    cache: "no-store",
    signal: AbortSignal.timeout(30000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw Error(name + " HTTP " + response.status);
  return response.json();
}
export function published(p, data) {
  if (!data) return false;
  const latest = data["dist-tags"]?.latest;
  if (latest && latest !== "0.0.0-stage")
    assert.ok(
      compare(latest, p.version) <= 0,
      "Refusing to move latest backwards: " + p.name,
    );
  const entry = data.versions?.[p.version];
  if (!entry) return false;
  assert.equal(
    entry.dist.integrity,
    p.integrity,
    p.name + " integrity mismatch",
  );
  assert.equal(latest, p.version, p.name + " unexpected latest");
  return true;
}
export async function deliver(plan, mode, read, send, tag) {
  assert.ok(mode === "stage" || mode === "publish");
  const pending = [];
  const unregistered = [];
  const initial = new Set(registrations(tag).map((p) => p.name));
  for (const p of plan) {
    const data = await read(p.name);
    if (published(p, data)) continue;
    // New OIDC grants are scoped to a specific tag, package and archive.
    const latest = data?.["dist-tags"]?.latest;
    if (
      mode === "publish" &&
      (initial.has(p.name) || !latest || latest === "0.0.0-stage") &&
      !reservedForRelease(tag, p, data)
    )
      unregistered.push(p.name);
    pending.push(p);
  }
  if (unregistered.length)
    throw Error(
      "Stage and approve new packages first: " + unregistered.join(", "),
    );
  for (const p of pending) await send(p);
}
// Registry metadata can become visible before the corresponding tarball.
async function downloadable(p, dist, request) {
  const url = new URL(dist.tarball);
  assert.equal(url.origin, new URL(registry).origin, "Unexpected tarball origin");
  const response = await request(url, {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) return false;
    throw Error(p.name + " tarball HTTP " + response.status);
  }
  const hash = createHash("sha512");
  for await (const chunk of response.body) hash.update(chunk);
  assert.equal(
    "sha512-" + hash.digest("base64"),
    p.integrity,
    p.name + " tarball integrity mismatch",
  );
  return true;
}
export async function confirmPublished(
  plan,
  read,
  { pause = wait, request = fetch } = {},
) {
  let pending = plan;
  for (let attempt = 0; ; attempt++) {
    const missing = [];
    for (const p of pending) {
      const data = await read(p.name);
      if (
        !published(p, data) ||
        !(await downloadable(p, data.versions[p.version].dist, request))
      )
        missing.push(p);
    }
    if (!missing.length) return;
    const names = missing.map((p) => p.name).join(", ");
    if (attempt >= 30) throw Error("Not visible on npm: " + names);
    console.log("Waiting for npm: " + names);
    pending = missing;
    await pause(20000);
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode, tag, dir] = process.argv.slice(2);
  const plan = validate(dir, tag, mode === "confirm" ? "publish" : mode);
  if (mode === "check") console.log("Verified release plan", tag, plan.length);
  else if (mode === "confirm") await confirmPublished(plan, lookup);
  else {
    const stage = mode === "stage";
    assert.equal(process.env.GITHUB_REPOSITORY, "oz-coden/Hagent");
    const manual = stage || process.env.RELEASE_MODE === "resume";
    assert.equal(
      process.env.GITHUB_EVENT_NAME,
      manual ? "workflow_dispatch" : "release",
    );
    assert.equal(
      process.env.GITHUB_REF,
      manual ? "refs/heads/main" : "refs/tags/" + tag,
    );
    const start =
      stage && process.env.RESUME
        ? plan.findIndex((p) => p.name === process.env.RESUME)
        : 0;
    assert.ok(start >= 0, "Unknown resume package");
    const send = (p) => {
      const file = join(dir, p.filename);
      assert.equal(digest(file), p.integrity);
      console.log(mode, p.name, p.version);
      execFileSync(
        "npm",
        [
          ...(stage ? ["stage"] : []),
          "publish",
          "./" + file,
          "--access=public",
          "--ignore-scripts",
          "--tag=latest",
          "--registry=" + registry,
        ],
        { stdio: "inherit" },
      );
    };
    await deliver(plan.slice(start), mode, lookup, send, tag);
  }
}
