import { randomUUID } from "node:crypto";
import type { Context, Identity } from "hargeness";
import { check, key, named, natural, type Queries } from "./database.js";

import type {
  MemoryPolicy,
  MemorySource,
  MemoryNote,
} from "@hargeness/service-runtime";
export function setupMemory({ db }: Queries, limit: number) {
  check(natural(limit));
  db.exec(`CREATE TABLE IF NOT EXISTS notes(
 id TEXT PRIMARY KEY,owner TEXT,scope TEXT,principal TEXT,author TEXT,subject TEXT,creator TEXT,
 body TEXT,shared INTEGER,origin TEXT,excerpt TEXT,public INTEGER,updatedMs INTEGER,version INTEGER,
 UNIQUE(owner,shared,body));
 CREATE TABLE IF NOT EXISTS forgotten(owner TEXT,id TEXT,PRIMARY KEY(owner,id));
 CREATE TABLE IF NOT EXISTS optout(owner TEXT PRIMARY KEY);`);
}
function clean(text: string) {
  check(typeof text === "string");
  const t = text.normalize("NFC").trim();
  check(
    t &&
      t.length <= 4000 &&
      !/[\x00-\x08\x0b\x0c\x0e-\x1f]|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{16,}/.test(
        t,
      ),
  );
  return t;
}
export function memory(
  q: Queries,
  owner: Identity,
  namespace: string,
  policy: MemoryPolicy,
  access: (w: Identity) => void,
) {
  const { one, all, write, atomic, db } = q,
    limit = policy.limit ?? 500;
  const partition = (w: Identity) =>
    JSON.stringify([w.scope, w.principal, namespace]);
  const self = partition(owner);
  function manage(w: Identity) {
    access(w);
    check(w.audience === "self");
  }
  const opted = (w: Identity) =>
    !!one("SELECT 1 FROM optout WHERE owner=?", partition(w));
  let sources = new WeakMap<
    object,
    {
      run: string;
      identity: string;
      source: MemorySource;
      expires: number;
      signal: AbortSignal;
    }
  >();
  function save(
    w: Identity,
    text: string,
    shared: boolean,
    source?: MemorySource,
  ) {
    manage(w);
    check(
      typeof shared === "boolean" &&
        (!shared || policy.sharedWriter?.(w) === true),
    );
    const body = clean(text);
    return atomic(() => {
      check(!opted(w));
      const old = one(
        "SELECT id FROM notes WHERE owner=? AND shared=? AND body=?",
        self,
        +shared,
        body,
      );
      if (old) return String(old.id);
      check(
        Number(one("SELECT count(*) n FROM notes WHERE owner=?", self)!.n) <
          limit,
      );
      const id = randomUUID();
      write(
        "INSERT INTO notes VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1)",
        id,
        self,
        w.scope,
        w.principal,
        source?.author ?? w.principal,
        source?.subject ?? w.principal,
        w.principal,
        body,
        +shared,
        source?.origin ?? null,
        source?.excerpt ?? null,
        Number(source?.public ?? false),
        Date.now(),
      );
      return id;
    });
  }
  function search(w: Identity, query: string, origin?: string) {
    check(
      named(w.principal) &&
        named(w.scope) &&
        named(w.audience) &&
        typeof query === "string" &&
        query.length <= 4000,
    );
    const match = query.trim().normalize("NFC").toLowerCase();
    if (w.scope !== owner.scope || opted(w) || opted(owner)) return [];
    const rows = all(
      "SELECT * FROM notes WHERE owner=? AND (principal=? OR shared=1) ORDER BY updatedMs DESC,rowid DESC",
      self,
      w.principal,
    );
    const result: MemoryNote[] = [];
    for (const n of rows) {
      const mine = w.principal === owner.principal && w.audience === "self";
      let text: string;
      if (mine) text = String(n.body);
      else {
        if (
          !origin ||
          n.public !== 1 ||
          origin !== n.origin ||
          !n.excerpt ||
          !n.author ||
          !n.subject
        )
          continue;
        text = String(n.excerpt);
        if (policy.publicOrigin?.(w, String(n.author), origin, text) !== true)
          continue;
      }
      if (text.toLowerCase().includes(match))
        result.push({
          id: String(n.id),
          version: Number(n.version),
          shared: !!n.shared,
          text,
          updatedMs: Number(n.updatedMs),
        });
    }
    return result;
  }
  function remove(id: string) {
    write("DELETE FROM notes WHERE owner=? AND id=?", self, id);
    write("INSERT INTO forgotten VALUES(?,?)", self, id);
  }
  return {
    // Only the authenticated host receives this capability. Never serialize its handle.
    issue(c: Context, source: MemorySource) {
      manage(c);
      c.signal.throwIfAborted();
      check(
        named(c.run) &&
          source.author === c.principal &&
          source.subject === c.principal &&
          named(source.origin) &&
          typeof source.public === "boolean" &&
          !opted(c),
      );
      const original = clean(source.original);
      if (source.public)
        check(
          source.excerpt &&
            clean(source.excerpt) === source.excerpt &&
            original.includes(source.excerpt),
        );
      const handle = Object.freeze({});
      sources.set(handle, {
        identity: key(c),
        run: c.run,
        source: structuredClone(source),
        expires: Math.min(c.deadlineMs, Date.now() + 60000),
        signal: c.signal,
      });
      return handle;
    },
    remember(c: Context, handle: object, text: string, shared = false) {
      const x = sources.get(handle);
      sources.delete(handle);
      check(
        x &&
          x.signal === c.signal &&
          !x.signal.aborted &&
          x.identity === key(c) &&
          x.run === c.run &&
          x.expires > Date.now() &&
          clean(x.source.original).includes(clean(text)),
      );
      const s = x.source;
      if (s.public)
        check(
          s.excerpt &&
            clean(text).includes(s.excerpt) &&
            policy.publicOrigin?.(c, s.author, s.origin, s.excerpt) === true,
        );
      return save(c, text, shared, s);
    },
    add(w: Identity, text: string, shared = false) {
      return save(w, text, shared);
    },
    search,
    update(w: Identity, id: string, version: number, text: string) {
      manage(w);
      sources = new WeakMap();
      check(!opted(w) && natural(version));
      const body = clean(text);
      atomic(() => {
        write(
          `UPDATE notes SET body=?,version=version+1,updatedMs=?,public=0,excerpt=NULL,origin=NULL,shared=0
 WHERE id=? AND owner=? AND version=?`,
          body,
          Date.now(),
          id,
          self,
          version,
        );
      });
    },
    remove(w: Identity, id: string, version: number) {
      manage(w);
      sources = new WeakMap();
      atomic(() => {
        check(
          one(
            "SELECT 1 FROM notes WHERE id=? AND owner=? AND version=?",
            id,
            self,
            version,
          ),
        );
        remove(id);
      });
    },
    forget(w: Identity) {
      manage(w);
      sources = new WeakMap();
      atomic(() => {
        for (const r of all("SELECT id FROM notes WHERE owner=?", self))
          remove(String(r.id));
      });
    },
    enabled(w: Identity) {
      manage(w);
      return !opted(w);
    },
    enable(w: Identity, flag: boolean) {
      manage(w);
      sources = new WeakMap();
      check(typeof flag === "boolean");
      db.prepare(
        flag
          ? "DELETE FROM optout WHERE owner=?"
          : "INSERT OR IGNORE INTO optout VALUES(?)",
      ).run(self);
    },
    deletions(w: Identity) {
      manage(w);
      return all("SELECT id FROM forgotten WHERE owner=?", self).map((x) =>
        String(x.id),
      );
    },
    restoreDeletions(w: Identity, ids: readonly string[]) {
      manage(w);
      sources = new WeakMap();
      atomic(() => {
        for (const id of ids) {
          check(named(id));
          db.prepare("DELETE FROM notes WHERE owner=? AND id=?").run(self, id);
          db.prepare("INSERT OR IGNORE INTO forgotten VALUES(?,?)").run(
            self,
            id,
          );
        }
      });
    },
  };
}
