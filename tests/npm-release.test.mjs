import test from "node:test";
import assert from "node:assert/strict";
import { deliver, published } from "../scripts/npm-release.mjs";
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
test("publish checks registry visibility before dependents and resumes safely", async () => {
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
