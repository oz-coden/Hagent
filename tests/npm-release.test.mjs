import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import {
  confirmPublished,
  deliver,
  published,
} from "../scripts/npm-release.mjs";
const plan = ["core", "tool"].map((name) => ({
  name,
  version: "0.2.0",
  integrity: "sha512-" + createHash("sha512").update(name).digest("base64"),
}));
const previous = { "dist-tags": { latest: "0.1.1" }, versions: {} };
function data(p) {
  return {
    "dist-tags": { latest: p.version },
    versions: {
      [p.version]: {
        dist: {
          integrity: p.integrity,
          tarball: "https://registry.npmjs.org/" + p.name,
        },
      },
    },
  };
}
test("release preflight refuses conflicts and older replays before sending", async () => {
  const [a, b] = plan;
  assert.throws(() => published(a, data({ ...a, version: "0.10.0" })));
  await assert.rejects(
    deliver(
      plan,
      "publish",
      (name) => (name === b.name ? data({ ...b, integrity: "bad" }) : null),
      assert.fail,
    ),
    /integrity mismatch/,
  );
});
test("publish resumes without duplicating visible packages", async () => {
  const sent = [],
    db = new Map();
  const run = () =>
    deliver(
      plan,
      "publish",
      (name) => db.get(name) ?? previous,
      (p) => {
        if (p === plan[1] && !db.has("resume")) throw Error("interrupted");
        sent.push(p.name);
        db.set(p.name, data(p));
      },
    );
  await assert.rejects(run(), /interrupted/);
  db.set("resume", true);
  await run();
  await run();
  assert.deepEqual(sent, ["core", "tool"]);
});
test("stage never expects public versions before approval", async () => {
  const sent = [];
  await deliver(
    plan,
    "stage",
    () => null,
    (p) => sent.push(p.name),
  );
  assert.deepEqual(sent, ["core", "tool"]);
});

test("send all packages before waiting for registry propagation", async () => {
  const sent = [];
  let reads = 0;
  await deliver(
    plan,
    "publish",
    () => {
      reads++;
      return previous;
    },
    (p) => sent.push(p.name),
  );
  assert.equal(reads, 2);
  assert.deepEqual(sent, ["core", "tool"]);
  const seen = [];
  let ready = false;
  await confirmPublished(
    plan,
    (name) => {
      seen.push(name);
      if (name === "core" && !ready) return null;
      return data(plan.find((p) => p.name === name));
    },
    {
      pause: () => { ready = true; },
      request: (url) => new Response(url.pathname.slice(1)),
    },
  );
  assert.deepEqual(seen, ["core", "tool", "core"]);
});
test("confirmation fails on mismatched or missing releases", async () => {
  await assert.rejects(
    confirmPublished(plan, () => data({ ...plan[0], integrity: "bad" })),
    /integrity mismatch/,
  );
  await assert.rejects(
    confirmPublished(
      plan,
      () => null,
      { pause: () => {} },
    ),
    /Not visible on npm: core, tool/,
  );
});

test("mixed releases stage missing versions and never start direct publication before registration", async () => {
  const initial = { name: "new", version: "0.1.0", integrity: "new" };
  const mixed = [...plan, initial];
  for (const entry of [
    null,
    { "dist-tags": { latest: "0.0.0-stage" }, versions: {} },
  ]) {
    const read = (name) =>
      name === initial.name
        ? entry
        : name === "tool"
          ? data(plan[1])
          : previous;
    await assert.rejects(
      deliver(mixed, "publish", read, assert.fail),
      /approve new packages first: new/,
    );
    const staged = [];
    await deliver(mixed, "stage", read, (p) => staged.push(p));
    assert.deepEqual(staged, [plan[0], initial]);
  }
  const sent = [];
  await deliver(
    mixed,
    "publish",
    (name) => (name === "new" ? data(initial) : previous),
    (p) => sent.push(p),
  );
  assert.deepEqual(sent, plan);
});

test("confirmation waits for missing tarballs and retries only incomplete packages", async () => {
  const downloads = [];
  let pauses = 0;
  await confirmPublished(
    plan,
    (name) => data(plan.find((p) => p.name === name)),
    {
      pause: () => { pauses++; },
      request: (url, options) => {
        assert.equal(options.redirect, "error");
        const name = url.pathname.slice(1);
        downloads.push(name);
        if (name === "tool" && !pauses) return new Response(null, { status: 404 });
        return new Response(name);
      },
    },
  );
  assert.equal(pauses, 1);
  assert.deepEqual(downloads, ["core", "tool", "tool"]);
});

test("confirmation stops on corrupt archives or unexpected download locations", async () => {
  const p = plan[0];
  const entry = data(p);
  const check = (request) =>
    confirmPublished([p], () => entry, { pause: assert.fail, request });
  await assert.rejects(check(() => new Response("other")), /tarball integrity mismatch/);
  await assert.rejects(check(() => new Response(null, { status: 403 })), /HTTP 403/);
  entry.versions[p.version].dist.tarball = "https://unexpected.example/archive.tgz";
  await assert.rejects(check(assert.fail), /Unexpected tarball origin/);
});
