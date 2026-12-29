/** Structural subset of node:sqlite. */
export interface SQLiteConnection {
  readonly isTransaction: boolean;
  exec(sql: string): void;
  prepare(sql: string): {
    all(): Record<string, unknown>[];
    run(...values: string[]): unknown;
  };
}

export interface Operation {
  id: string;
  key: string;
  fingerprint: string;
  resource: string;
  limit: number;
  state: "pending" | "running" | "succeeded" | "unknown" | "not-executed";
  updated: number;
  expires?: number;
  retainMs?: number;
  result?: string;
}

/** Serialize the synchronous callback and commit all changes atomically.
 * A remote implementation may return a Promise after committing. */
export interface OperationStore {
  transaction<T>(edit: (rows: Map<string, Operation>) => T): T | Promise<T>;
}

function synchronous<T>(value: T): T {
  if (typeof (value as { then?: unknown } | null)?.then === "function") {
    void Promise.resolve(value).catch(() => {});
    throw TypeError("Expected a synchronous callback");
  }
  return value;
}

export function memoryStore(): OperationStore {
  let rows = new Map<string, Operation>();
  let editing = false;
  return {
    transaction(edit) {
      if (editing) throw Error("Nested transaction");
      editing = true;
      try {
        const next = structuredClone(rows);
        const result = synchronous(edit(next));
        rows = next;
        return result;
      } finally {
        editing = false;
      }
    },
  };
}

/** The host owns the connection. Use a dedicated database. */
export function sqliteStore(db: SQLiteConnection): OperationStore {
  db.exec(
    "CREATE TABLE IF NOT EXISTS hagent_tool_operations (id TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT",
  );
  const list = db.prepare("SELECT id, record FROM hagent_tool_operations");
  const write = db.prepare(
    "INSERT OR REPLACE INTO hagent_tool_operations VALUES (?,?)",
  );
  const remove = db.prepare("DELETE FROM hagent_tool_operations WHERE id=?");
  return {
    transaction(edit) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const original = new Map(
          list.all().map((r) => [String(r.id), String(r.record)]),
        );
        const rows = new Map<string, Operation>();
        for (const [id, text] of original) rows.set(id, JSON.parse(text));
        const result = synchronous(edit(rows));
        for (const id of original.keys()) if (!rows.has(id)) remove.run(id);
        for (const [id, row] of rows) {
          const text = JSON.stringify(row);
          if (original.get(id) !== text) write.run(id, text);
        }
        db.exec("COMMIT");
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
