import test from "node:test";
import assert from "node:assert/strict";
import { confirmPublished, deliver, published } from "../scripts/npm-release.mjs";
const plan = ["core", "tool"].map((name) => ({
  name,
  version: "0.2.0",
  integrity: "sha512-" + name,
}));
function data(p) {
  return {
    "dist-tags": { latest: p.version },
    versions: { [p.version]: { dist: { integrity: p.integrity } } },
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
      (name) => db.get(name),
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
  await deliver(plan, "publish", () => {
    reads++;
    return null;
  }, (p) => sent.push(p.name));
  assert.equal(reads, 2);
  assert.deepEqual(sent, ["core", "tool"]);
  const seen = [];
  let ready = false;
  await confirmPublished(plan, (name) => {
    seen.push(name);
    if (name === "core" && !ready) return null;
    return data(plan.find((p) => p.name === name));
  }, () => { ready = true; });
  assert.deepEqual(seen, ["core", "tool", "core"]);
});
test("confirmation fails on mismatched or missing releases", async () => {
  await assert.rejects(confirmPublished(plan, () => data({ ...plan[0], integrity: "bad" })), /integrity mismatch/);
  await assert.rejects(confirmPublished(plan, () => null, () => {}), /Not visible on npm: core, tool/);
});
