import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

export interface Table<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  delete(key: string): boolean;
  values(): T[];
  batch(changes: readonly { id: string; value: T | undefined }[]): void;
}

export interface Storage {
  table<T>(name: string): Table<T>;
  close(): void;
}

const application = 0x48415247;
const schema = `CREATE TABLE documents (
  bucket TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL CHECK (json_valid(value)),
  PRIMARY KEY (bucket, id)
) STRICT`;

const unsupported = "Unsupported Hagent database format";

function checkSchema(db: DatabaseSync) {
  const objects = db
    .prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL")
    .all();
  if (
    db.prepare("PRAGMA application_id").get()?.application_id !== application ||
    db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
    objects.length !== 1 ||
    objects[0]?.sql !== schema
  )
    throw new Error(unsupported);
}

function prepareFile(path: string) {
  if (path === ":memory:") return { path, fresh: true };
  if (!path || path.startsWith("file:"))
    throw new Error("Expected a SQLite file path");
  const fresh = !existsSync(path);
  if (!fresh) path = realpathSync.native(path);

  // Even a read can start WAL recovery. Reject sidecars before SQLite opens
  // the file, including leftovers where the main database is missing.
  if (
    existsSync(path + "-wal") ||
    existsSync(path + "-shm") ||
    (fresh && existsSync(path + "-journal"))
  )
    throw new Error(unsupported);
  if (fresh) {
    closeSync(openSync(path, "wx", 0o600));
  } else {
    // SQLite file header offsets 18 and 19 must both use rollback format.
    const fd = openSync(path, "r");
    try {
      const versions = Buffer.alloc(2);
      if (
        readSync(fd, versions, 0, 2, 18) !== 2 ||
        versions.readUInt16BE() !== 0x0101
      )
        throw new Error(unsupported);
    } finally {
      closeSync(fd);
    }
    // Check the main file without replaying a foreign rollback journal.
    // The host owns this path exclusively throughout the check and open.
    const probe = new DatabaseSync(pathToFileURL(path).href + "?immutable=1", {
      readOnly: true,
    });
    try {
      checkSchema(probe);
    } finally {
      probe.close();
    }
  }
  return { path, fresh };
}

function encode(value: unknown) {
  const text = JSON.stringify(value);
  if (text === undefined || !isDeepStrictEqual(JSON.parse(text), value))
    throw new TypeError("Expected lossless JSON data");
  return text;
}

function key(value: string) {
  if (typeof value !== "string") throw new TypeError("Expected a string key");
  // JSON quoting also preserves embedded NULs in SQLite TEXT bindings.
  return JSON.stringify(value);
}

/** Only a newly created file can be initialized. One owner per database. */
export function sqlite(filename: string): Storage {
  const { path, fresh } = prepareFile(filename);
  const db = new DatabaseSync(path);
  try {
    if (fresh) {
      db.exec(`BEGIN;
        PRAGMA application_id = ${application};
        PRAGMA user_version = 1;
        ${schema};
        COMMIT`);
    }
    checkSchema(db);

    const one = db.prepare(
      "SELECT value FROM documents WHERE bucket=? AND id=?",
    );
    const all = db.prepare("SELECT value FROM documents WHERE bucket=?");
    const upsert = db.prepare(`INSERT INTO documents VALUES (?,?,?)
      ON CONFLICT(bucket,id) DO UPDATE SET value=excluded.value`);
    const remove = db.prepare("DELETE FROM documents WHERE bucket=? AND id=?");
    return {
      close: () => db.close(),
      table<T>(name: string) {
        const bucket = key(name);
        return {
          get(id: string) {
            const row = one.get(bucket, key(id));
            return row ? (JSON.parse(String(row.value)) as T) : undefined;
          },
          set(id: string, value: T) {
            upsert.run(bucket, key(id), encode(value));
          },
          delete(id: string) {
            return remove.run(bucket, key(id)).changes === 1;
          },
          batch(changes) {
            db.exec("BEGIN IMMEDIATE");
            try {
              for (const { id, value } of changes) {
                if (value === undefined) remove.run(bucket, key(id));
                else upsert.run(bucket, key(id), encode(value));
              }
              db.exec("COMMIT");
            } catch (error) {
              db.exec("ROLLBACK");
              throw error;
            }
          },
          values() {
            return all
              .all(bucket)
              .map((row) => JSON.parse(String(row.value)) as T);
          },
        };
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Acquire a writer lock before reading host tables. The caller owns the connection. */
export function immediate<T>(
  db: Pick<DatabaseSync, "exec" | "isTransaction">,
  write: () => T,
): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    if (typeof (result as {then?: unknown} | null)?.then === "function") {
      void Promise.resolve(result).catch(() => {});
      throw TypeError("Expected synchronous transaction");
    }
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
