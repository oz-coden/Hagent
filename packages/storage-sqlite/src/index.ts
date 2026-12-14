import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

export interface Table<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  delete(key: string): boolean;
  values(): T[];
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

function create(path: string) {
  if (path === ":memory:") return true;
  // SQLite treats file: as a URI, whereas openSync treats it literally.
  if (!path || path.startsWith("file:"))
    throw new Error("Expected a SQLite file path");
  try {
    closeSync(openSync(path, "wx", 0o600));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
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
export function sqlite(path: string): Storage {
  const fresh = create(path);
  const db = new DatabaseSync(path);
  try {
    if (fresh) {
      db.exec(`BEGIN;
        PRAGMA application_id = ${application};
        PRAGMA user_version = 1;
        ${schema};
        COMMIT`);
    }
    const objects = db
      .prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL")
      .all();
    if (
      db.prepare("PRAGMA application_id").get()?.application_id !==
        application ||
      db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
      objects.length !== 1 ||
      objects[0]?.sql !== schema
    )
      throw new Error("Unsupported Hargeness database format");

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
