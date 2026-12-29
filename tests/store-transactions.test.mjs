import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as delivery from "@hagent/delivery";
import * as limits from "@hagent/limits";
import * as control from "@hagent/tool-control";

function change(state) {
  if (state instanceof Map) {
    state.set("op", {
      id: "op", key: "k", fingerprint: "f", resource: "r",
      limit: 1, state: "pending", updated: 0,
    });
  } else state.paused = true;
}

function changed(state) {
  return state instanceof Map ? state.has("op") : state.paused;
}

for (const [name, api] of Object.entries({ delivery, limits, control })) {
  for (const backend of ["memory", "sqlite"]) {
    test(`${name} ${backend} rejects asynchronous and nested edits atomically`, async t => {
      const db = backend === "sqlite" ? new DatabaseSync(":memory:") : null;
      t.after(() => db?.close());
      const store = db ? api.sqliteStore(db) : api.memoryStore();

      for (const fail of [false, true]) {
        assert.throws(() => store.transaction(async state => {
          change(state);
          await Promise.resolve();
          if (fail) throw Error("late failure");
        }), /synchronous/);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(store.transaction(changed), false);
      }
      assert.throws(() => store.transaction(state => {
        change(state);
        store.transaction(change);
      }), /transaction/i);
      assert.equal(store.transaction(changed), false);
      store.transaction(change);
      assert.equal(store.transaction(changed), true);
      if (db) assert.equal(db.isTransaction, false);
    });
  }
}
