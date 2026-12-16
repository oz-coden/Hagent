import test from "node:test";
import assert from "node:assert/strict";
import { memory, memoryContext } from "@hagent/memory";

test("Host ranking sees only authorized active entries and sets its own limit", () => {
  const store = new Map();
  const view = memory({ ownerId: "u", scope: "project" }, store);
  for (let n = 1; n <= 105; n++) view.save(String(n));
  memory({ ownerId: "v", scope: "project" }, store).save("foreign");
  memory({ ownerId: "u", scope: "other" }, store).save("hidden");
  view.setEnabled(view.save("disabled").id, false);
  const score = ({ text }) => {
    assert.ok(Number.isFinite(Number(text)));
    return Number(text);
  };
  const recall = (limit) =>
    memoryContext(view, { recall: { limit, score } }).items;
  assert.deepEqual(recall(1), ["105"]);
  assert.deepEqual(recall(5), ["105", "104", "103", "102", "101"]);
  assert.equal(recall(200).length, 105);
  assert.deepEqual(
    memoryContext(view, { recall: { limit: 0, score: assert.fail } }).items,
    [],
  );
  assert.deepEqual(memoryContext(view, {}), { items: [] });
  for (const n of [-1, NaN, 0.5, Infinity]) assert.throws(() => recall(n));
});

test("Host can reject stale extraction, deny access or cancel while extraction runs", async () => {
  for (const reason of ["forget", "revoke", "abort", "accept"]) {
    const view = memory({ scope: "personal" });
    const controller = new AbortController();
    let current = true,
      revision = 0;
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const prepared = memoryContext(view, {
      capture: {
        async extract() {
          started.resolve();
          return pending.promise;
        },
        accept: () => revision === 0,
      },
    });
    const done = prepared.afterReply(
      "result",
      controller.signal,
      async () => current,
    );
    await started.promise;
    if (reason === "forget") revision++;
    if (reason === "revoke") current = false;
    if (reason === "abort") controller.abort();
    const text = "a".repeat(500);
    pending.resolve(text);
    await done;
    assert.deepEqual(
      view.list().map((e) => e.text),
      reason === "accept" ? [text] : [],
    );
  }
});
