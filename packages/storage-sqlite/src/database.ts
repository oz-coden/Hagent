import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Identity } from "hargeness";
export function check(x: unknown): asserts x {
  if (!x) throw Error("Store constraint");
}
export const natural = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
export const named = (s: unknown): s is string =>
  typeof s === "string" &&
  !!s.trim() &&
  s.length <= 512 &&
  !/[\0-\x1f]/.test(s);
export const key = (w: Identity) =>
  JSON.stringify([w.scope, w.principal, w.audience]);
export const month = () => new Date().toISOString().slice(0, 7);
export function queries(db: DatabaseSync) {
  const one = (sql: string, ...x: SQLInputValue[]) => db.prepare(sql).get(...x);
  const all = (sql: string, ...x: SQLInputValue[]) => db.prepare(sql).all(...x);
  const write = (sql: string, ...x: SQLInputValue[]) =>
    check(db.prepare(sql).run(...x).changes === 1);
  function atomic<T>(fn: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  return { db, one, all, write, atomic };
}
export type Queries = ReturnType<typeof queries>;
