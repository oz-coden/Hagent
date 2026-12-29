import { synchronous } from "./synchronous.js";

/** Structural subset of node:sqlite. */
export interface SQLiteConnection {
  readonly isTransaction: boolean;
  exec(sql: string): void;
  prepare(sql: string): {
    all(...values: string[]): Record<string, unknown>[];
    run(...values: string[]): unknown;
  };
}
import type { State, Store } from "./types.js";
function initial(): State {
  return {
    paused: false,
    waiting: [],
    running: [],
    counters: [],
    recent: [],
    stats: {
      starts: 0,
      blocked: 0,
      rejected: 0,
      cancelled: 0,
      expired: 0,
      timedOut: 0,
      waitMs: 0,
      maxWaitMs: 0,
    },
  };
}
export function memoryStore(): Store {
  let state = initial();
  let editing = false;
  return {
    transaction(edit) {
      if (editing) throw Error("Nested transaction");
      editing = true;
      try {
        const next = structuredClone(state);
        const result = synchronous(edit(next));
        state = next;
        return result;
      } finally {
        editing = false;
      }
    },
  };
}
export function sqliteStore(db: SQLiteConnection, name = "default"): Store {
  db.exec(
    "CREATE TABLE IF NOT EXISTS hagent_limits_v1 (name TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT",
  );
  const read = db.prepare("SELECT state FROM hagent_limits_v1 WHERE name=?");
  const write = db.prepare(
    "INSERT OR REPLACE INTO hagent_limits_v1 VALUES (?,?)",
  );
  return {
    transaction(edit) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = read.all(name)[0];
        const state: State = row ? JSON.parse(String(row.state)) : initial();
        const before = row ? String(row.state) : JSON.stringify(state);
        const result = synchronous(edit(state));
        const after = JSON.stringify(state);
        if (after !== before) write.run(name, after);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
