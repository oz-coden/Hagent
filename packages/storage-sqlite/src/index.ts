import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { isAbsolute, dirname } from "node:path";
import {
  lstatSync,
  openSync,
  closeSync,
  realpathSync,
  constants,
} from "node:fs";
import type { Identity, Outcome, Evidence, Event } from "hargeness";
import type { Store, StoredRun, RunSummary } from "@hargeness/service-runtime";

function check(x: unknown): asserts x {
  if (!x) throw Error("Store constraint");
}
const key = (w: Identity) => JSON.stringify([w.scope, w.principal, w.audience]);
const month = () => new Date().toISOString().slice(0, 7);
export type Options = {
  path: string;
  namespace?: string;
  owner: Identity;
  monthlyTokens: number;
  runTokens: number;
};

export function openStore({
  path,
  owner,
  namespace = "",
  monthlyTokens,
  runTokens,
}: Options): Store {
  const identity = key(owner);
  const ownerKey = JSON.stringify([identity, namespace]);
  const access = (w: Identity) => check(key(w) === identity);
  for (const n of [monthlyTokens, runTokens])
    check(Number.isSafeInteger(n) && n > 0);
  check(isAbsolute(path) && realpathSync(dirname(path)) === dirname(path));
  const dir = lstatSync(dirname(path));
  check(dir.uid === process.getuid!() && (dir.mode & 0o077) === 0);
  // Closing a second descriptor for an existing DB releases this process's
  // POSIX locks, even if SQLite later rejects the duplicate connection.
  try {
    closeSync(
      openSync(
        path,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_RDWR |
          constants.O_NOFOLLOW,
        0o600,
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const file = lstatSync(path);
  check(
    file.isFile() &&
      file.nlink === 1 &&
      file.uid === dir.uid &&
      (file.mode & 0o077) === 0,
  );
  const db = new DatabaseSync(path);
  const one = (sql: string, ...x: SQLInputValue[]) => db.prepare(sql).get(...x);
  const all = (sql: string, ...x: SQLInputValue[]) => db.prepare(sql).all(...x);
  const write = (sql: string, ...x: SQLInputValue[]) =>
    check(db.prepare(sql).run(...x).changes === 1);
  function atomic<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const x = fn();
      db.exec("COMMIT");
      return x;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  // One local writer per database. Reopening owns recovery only after the
  // previous connection has released the exclusive SQLite lock.
  function recover() {
    atomic(() => {
      db.exec(`
 UPDATE runs SET status='pending',code='archive'
 WHERE status='settling' OR (status IN ('done','limited') AND answer IS NULL)
 OR (status IN ('accepted','running') AND EXISTS
    (SELECT 1 FROM events WHERE events.run=runs.run AND type='settling'));
 UPDATE ops SET state='unknown' WHERE state='started';
 UPDATE ops SET state='unstarted' WHERE state='claimed';
 UPDATE attempts SET state='released',held=0 WHERE state='reserved';
 UPDATE attempts SET state='pending' WHERE state='submitted';
 UPDATE runs SET status=CASE WHEN EXISTS(SELECT 1 FROM ops WHERE ops.run=runs.run AND state='unknown')
 THEN 'pending' ELSE 'interrupted' END WHERE status IN ('accepted','running');
 `);
    });
  }
  try {
    db.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=DELETE;
 PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
 CREATE TABLE IF NOT EXISTS runs(run TEXT PRIMARY KEY,owner TEXT,intent TEXT, fingerprint TEXT,status TEXT,answer TEXT,patch TEXT,acceptedMs INTEGER,code TEXT, UNIQUE(owner,intent));
 CREATE TABLE IF NOT EXISTS events(run TEXT REFERENCES runs,seq INTEGER,type TEXT,status TEXT,PRIMARY KEY(run,seq));
 CREATE TABLE IF NOT EXISTS sealed(family TEXT,intent TEXT,reason TEXT,PRIMARY KEY(family,intent));
 CREATE TABLE IF NOT EXISTS ops(id TEXT PRIMARY KEY,run TEXT REFERENCES runs,intent TEXT,family TEXT,resource TEXT,fingerprint TEXT,plan TEXT,fence TEXT,state TEXT,result TEXT,proof TEXT);
 CREATE INDEX IF NOT EXISTS ops_by_run ON ops(run,state);
 CREATE INDEX IF NOT EXISTS resource_state ON ops(resource,state);
 CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY,run TEXT REFERENCES runs,period TEXT,reserved INTEGER,held INTEGER,state TEXT,input INTEGER,output INTEGER,evidence TEXT);
 CREATE INDEX IF NOT EXISTS period_idx ON attempts(period);
 `);
    const columns = all("PRAGMA table_info(runs)").map((c) => c.name);
    if (!columns.includes("acceptedMs"))
      db.exec("ALTER TABLE runs ADD COLUMN acceptedMs INTEGER");
    if (!columns.includes("code"))
      db.exec("ALTER TABLE runs ADD COLUMN code TEXT");
    recover();
  } catch (e) {
    db.close();
    throw e;
  }
  const seal = (family: string, intent: string, reason: string) =>
    db
      .prepare("INSERT OR IGNORE INTO sealed VALUES(?,?,?)")
      .run(family, intent, reason);
  // Scoped to this exclusive writer. If even the fallback cannot be saved,
  // keep the run closed to late commits and hide unconfirmed artifacts.
  const uncertain = new Set<string>();
  const summaryFields = `run,intent,CASE WHEN status='settling' THEN 'running' ELSE status END AS status,acceptedMs,code,patch<>'' AS hasPatch,
    (SELECT count(*) FROM ops WHERE ops.run=runs.run AND state='ok') AS completedOps,
    (SELECT count(*) FROM ops WHERE ops.run=runs.run AND state<>'ok') AS otherOps`;
  function summary(row: NonNullable<ReturnType<typeof one>>): RunSummary {
    const unresolved = uncertain.has(String(row.run));
    return {
      run: String(row.run),
      intent: String(row.intent),
      status: unresolved ? "pending" : (row.status as RunSummary["status"]),
      acceptedMs: row.acceptedMs == null ? null : Number(row.acceptedMs),
      code: unresolved ? "archive" : row.code == null ? null : String(row.code),
      patchAvailable: !unresolved && row.status === "done" && !!row.hasPatch,
      completedOps: Number(row.completedOps),
      otherOps: Number(row.otherOps),
    };
  }
  function readRun(row: ReturnType<typeof one>): StoredRun | null {
    if (!row) return null;
    const run = String(row.run);
    return {
      ...summary(row),
      text: uncertain.has(run) ? "" : String(row.answer ?? ""),
      commands: all(
        "SELECT result FROM ops WHERE run=? AND state='ok' ORDER BY rowid",
        run,
      ).flatMap((x) => {
        const value = JSON.parse(String(x.result)).value;
        return typeof value.command === "string" &&
          Number.isInteger(value.exit) &&
          typeof value.output === "string"
          ? [{ command: value.command, exit: value.exit, output: value.output }]
          : [];
      }),
      operations: all(
        "SELECT id FROM ops WHERE run=? AND state='unknown'",
        run,
      ).map((x) => String(x.id)),
    };
  }
  function totals(run?: string) {
    const row = one(
      `SELECT COUNT(*) n,COALESCE(SUM(input),0) i,COALESCE(SUM(output),0) o,COALESCE(SUM(held),0) held,COALESCE(SUM(state='pending'),0) pending FROM attempts WHERE ${run ? "run=?" : "period=?"}`,
      run ?? month(),
    )!;
    const limit = run ? runTokens : monthlyTokens;
    const input = Number(row.i),
      output = Number(row.o),
      held = Number(row.held);
    return {
      attempts: Number(row.n),
      input,
      output,
      held,
      pending: Number(row.pending),
      remaining: Math.max(0, limit - input - output - held),
      limit,
    };
  }
  function evidence(id: string, e: Evidence, final: boolean) {
    const r = one("SELECT * FROM attempts WHERE id=?", id);
    check(r && (r.state === "submitted" || (final && r.state === "reserved")));
    const input = e.usage?.input ?? null,
      output = e.usage?.output ?? null;
    const free =
      r.state === "reserved" ||
      (e.charge === "none" && !!e.proof && !e.conflict);
    for (const n of [input, output])
      check(n === null || (Number.isSafeInteger(n) && n >= 0));
    const known = !e.conflict && input !== null && output !== null;
    const held =
      free || known
        ? 0
        : Math.max(0, Number(r.reserved) - (input ?? 0) - (output ?? 0));
    write(
      "UPDATE attempts SET state=?,held=?,input=?,output=?,evidence=? WHERE id=?",
      final ? (known || free ? "finished" : "pending") : "submitted",
      held,
      input,
      output,
      JSON.stringify(e),
      id,
    );
  }
  const archive: Store["archive"] = async (w, r, patch, event, signal) => {
    access(w);
    signal.throwIfAborted();
    check(
      !uncertain.has(r.run) &&
        event.type === "terminal" &&
        event.run === r.run &&
        event.status === r.kind,
    );
    atomic(() => {
      record(event);
      write(
        "UPDATE runs SET status=?,code=?,answer=?,patch=? WHERE owner=? AND intent=? AND run=? AND status IN ('accepted','running','settling')",
        r.kind,
        "code" in r ? r.code : null,
        "text" in r ? r.text.slice(0, 100000) : "",
        r.kind === "done" ? patch : "",
        ownerKey,
        w.intent,
        r.run,
      );
    });
  };
  // No await between observing the receipt and fencing the losing write.
  // The connection owns SQLite's exclusive lock throughout this decision.
  const reconcile: Store["reconcile"] = (event, r, w) => {
    access(w);
    check(
      event.type === "terminal" &&
        event.run === r.run &&
        event.status === r.kind,
    );
    if (uncertain.has(r.run)) return "pending";
    try {
      // A failed rollback can leave a transaction open on this connection.
      // A row visible only inside that transaction is not a receipt.
      check(!db.isTransaction);
      const row = one(
        `SELECT runs.status,code,answer,patch IS NOT NULL AS archived,events.status AS receipt
         FROM runs LEFT JOIN events ON events.run=runs.run AND events.seq=? AND events.type='terminal'
         WHERE owner=? AND intent=? AND runs.run=?`,
        event.seq,
        ownerKey,
        w.intent,
        r.run,
      );
      if (!row) return "pending";
      if (
        row.archived &&
        row.receipt === r.kind &&
        row.status === r.kind &&
        row.code === ("code" in r ? r.code : null) &&
        row.answer === ("text" in r ? r.text.slice(0, 100000) : "")
      )
        return "committed";
      if (row.status === "pending" && row.code === "archive") return "pending";
      check(
        row.status === "accepted" ||
          row.status === "running" ||
          row.status === "settling",
      );
      atomic(() => {
        record({ ...event, status: "pending" });
        write(
          "UPDATE runs SET status='pending',code='archive' WHERE owner=? AND intent=? AND run=? AND status IN ('accepted','running','settling')",
          ownerKey,
          w.intent,
          r.run,
        );
      });
    } catch {
      // This is a local fence, not evidence of a successful database write.
      uncertain.add(r.run);
    }
    return "pending";
  };
  function record(e: Event) {
    write(
      "INSERT INTO events VALUES(?,?,?,?)",
      e.run,
      e.seq,
      e.type,
      e.status ?? null,
    );
  }
  return {
    admission: {
      async admit(w, intent, _bg, fingerprint, run) {
        access(w);
        write(
          "INSERT INTO runs(run,owner,intent,fingerprint,status,acceptedMs) VALUES(?,?,?,?,'accepted',?)",
          run,
          ownerKey,
          intent,
          fingerprint,
          Date.now(),
        );
      },
    },
    records: {
      // A plain Core host may use the same store without a workspace.
      terminal: {
        commit: (event, result, who, signal) =>
          archive(who, result, "", event, signal),
        reconcile,
      },
      async append(e) {
        check(e.type !== "terminal");
        atomic(() => {
          record(e);
          if (e.type === "started")
            write(
              "UPDATE runs SET status='running' WHERE run=? AND status='accepted'",
              e.run,
            );
          // Stop new operation starts and reservations before collecting artifacts.
          if (e.type === "settling")
            write(
              "UPDATE runs SET status='settling' WHERE owner=? AND run=? AND status IN ('accepted','running')",
              ownerKey,
              e.run,
            );
        });
      },
    },
    journal: {
      durable: true,
      async closeFamily(f, i, r) {
        seal(f, i, r);
      },
      async claim(c) {
        return atomic(() => {
          check(
            one(
              "SELECT run FROM runs WHERE run=? AND intent=? AND owner=? AND status='running'",
              c.run,
              c.intent,
              ownerKey,
            ),
          );
          const old = one("SELECT * FROM ops WHERE id=?", c.key);
          if (
            old &&
            (old.plan !== c.planDigest ||
              old.fingerprint !== c.fingerprint ||
              old.run !== c.run)
          )
            return { kind: "blocked" } as const;
          if (old?.state === "ok")
            return {
              kind: "cached",
              result: JSON.parse(String(old.result)) as Outcome,
            } as const;
          if (
            one(
              "SELECT 1 FROM sealed WHERE family=? AND intent=?",
              c.family,
              c.intent,
            ) ||
            one(
              "SELECT 1 FROM ops WHERE resource=? AND state IN ('claimed','started','unknown')",
              c.resource,
            ) ||
            (old && old.state !== "unstarted")
          )
            return { kind: "blocked" } as const;
          const fence = randomUUID();
          write(
            "INSERT OR REPLACE INTO ops VALUES(?,?,?,?,?,?,?,?,'claimed',NULL,NULL)",
            c.key,
            c.run,
            c.intent,
            c.family,
            c.resource,
            c.fingerprint,
            c.planDigest,
            fence,
          );
          return { kind: "owner", ticket: { key: c.key, fence } } as const;
        });
      },
      async start(t) {
        const r = db
          .prepare(
            `UPDATE ops SET state='started' WHERE id=? AND fence=? AND state='claimed'
 AND EXISTS(SELECT 1 FROM runs WHERE run=ops.run AND status='running')
 AND NOT EXISTS(SELECT 1 FROM sealed WHERE family=ops.family AND intent=ops.intent)`,
          )
          .run(t.key, t.fence);
        if (!r.changes) return "rejected";
      },
      async finish(t, result, closed) {
        atomic(() => {
          const r = one(
            "SELECT * FROM ops WHERE id=? AND fence=?",
            t.key,
            t.fence,
          );
          check(
            r &&
              r.state === (result.kind === "unstarted" ? "claimed" : "started"),
          );
          write(
            "UPDATE ops SET state=?,result=? WHERE id=?",
            result.kind,
            JSON.stringify(result),
            t.key,
          );
          if (closed) seal(String(r.family), String(r.intent), result.kind);
        });
      },
      async resolve(id, actor, proof, outcome) {
        check(
          actor === owner.principal &&
            proof.trim() &&
            (outcome.kind === "ok" ? outcome.receipt : outcome.noEffectProof),
        );
        write(
          "UPDATE ops SET state=?,result=?,proof=? WHERE id=? AND state='unknown'",
          outcome.kind,
          JSON.stringify(outcome),
          JSON.stringify({ actor, proof }),
          id,
        );
      },
      async recover() {
        recover();
      },
    },
    accounting: {
      async reserve(a) {
        access(a.identity);
        atomic(() => {
          const units = a.inputBytes + a.maxOutput + 256 + 32 * a.messageCount;
          check(
            Number.isSafeInteger(units) &&
              units > 0 &&
              units <= totals().remaining &&
              units <= totals(a.run).remaining,
          );
          check(
            one(
              "SELECT 1 FROM runs WHERE owner=? AND run=? AND status='running'",
              ownerKey,
              a.run,
            ),
          );
          write(
            "INSERT INTO attempts VALUES(?,?,?,?,?,'reserved',NULL,NULL,NULL)",
            a.id,
            a.run,
            month(),
            units,
            units,
          );
        });
      },
      async submit(id) {
        write(
          "UPDATE attempts SET state='submitted' WHERE id=? AND state='reserved'",
          id,
        );
      },
      async observe(id, e) {
        evidence(id, e, false);
      },
      async finish(id, e) {
        evidence(id, e, true);
      },
    },
    async report(w) {
      access(w);
      return totals();
    },
    async lookup(w, intent) {
      access(w);
      return readRun(
        one(
          `SELECT ${summaryFields},answer FROM runs WHERE owner=? AND intent=?`,
          ownerKey,
          intent,
        ),
      );
    },
    async recent(w) {
      access(w);
      return all(
        `SELECT ${summaryFields} FROM runs WHERE owner=? ORDER BY rowid DESC LIMIT 20`,
        ownerKey,
      ).map(summary);
    },
    archive,
    reconcile,
    async patch(w, run) {
      access(w);
      check(!uncertain.has(run));
      const row = one(
        "SELECT patch FROM runs WHERE owner=? AND run=? AND status='done'",
        ownerKey,
        run,
      );
      check(row?.patch);
      return String(row.patch);
    },
    async close() {
      db.close();
    },
  };
}
