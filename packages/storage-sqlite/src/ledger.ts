import type { Identity, Evidence, Attempt, Accounting } from "hargeness";
import { check, named, natural, month, type Queries } from "./database.js";
import type {
  Adjustment,
  ChargeRecord,
  Prices,
} from "@hargeness/service-runtime";
export function setupLedger({ db }: Queries, prices?: Prices) {
  if (prices) {
    check(
      [prices.monthlyMicros, prices.runMicros, prices.groupMicros ?? 0].every(
        natural,
      ),
    );
    const keys = new Set<string>();
    for (const r of prices.rates) {
      const id = JSON.stringify([r.provider, r.model]);
      check(
        named(r.provider) &&
          named(r.model) &&
          !keys.has(id) &&
          [
            r.inputPerK,
            r.outputPerK,
            r.requestMicros ?? 0,
            r.imageMicros ?? 0,
          ].every(natural),
      );
      check(
        (r.service === undefined || named(r.service)) &&
          (r.settlement === undefined ||
            ["estimate", "reported"].includes(r.settlement)),
      );
      keys.add(id);
    }
  }
  db.exec(`
 CREATE TABLE IF NOT EXISTS billing(
 id TEXT PRIMARY KEY REFERENCES costs,provider TEXT,model TEXT,service TEXT,grp TEXT,
 pricing TEXT,estimate INTEGER,fixed INTEGER,generation TEXT,settled TEXT,linked TEXT REFERENCES costs,createdMs INTEGER);
 CREATE INDEX IF NOT EXISTS generations ON billing(service,generation);
 CREATE INDEX IF NOT EXISTS charge_groups ON billing(grp);
 CREATE TABLE IF NOT EXISTS adjustments(op TEXT PRIMARY KEY,id TEXT REFERENCES costs,actor TEXT,reason TEXT,previous INTEGER,held INTEGER,actual INTEGER,atMs INTEGER);
 CREATE TABLE IF NOT EXISTS confirmations(id TEXT PRIMARY KEY REFERENCES costs,actor TEXT,evidence TEXT,atMs INTEGER);
 INSERT OR IGNORE INTO billing(id,grp,pricing,estimate,fixed,settled)
 SELECT id,run,'estimate',c.spent+c.held,0,CASE WHEN state='finished' THEN period END FROM costs c JOIN attempts USING(id);
 `);
}
function quote(
  input: number,
  output: number,
  i: number,
  o: number,
  fixed: number,
) {
  const n =
    Number(
      (BigInt(input) * BigInt(i) + BigInt(output) * BigInt(o) + 999n) / 1000n,
    ) + fixed;
  check(natural(n));
  return n;
}
function micros(cost: NonNullable<NonNullable<Evidence["usage"]>["cost"]>) {
  check(
    cost.currency === "USD" &&
      typeof cost.amount === "string" &&
      /^\d{1,12}(\.\d{1,120})?$/.test(cost.amount),
  );
  const [a, b = ""] = cost.amount.split(".");
  const n =
    Number(a) * 1000000 +
    Number(b.padEnd(6, "0").slice(0, 6)) +
    Number(/[1-9]/.test(b.slice(6)));
  check(natural(n));
  return n;
}
export function ledger(
  q: Queries,
  ownerKey: string,
  access: (w: Identity) => void,
  monthlyTokens: number,
  runTokens: number,
  prices?: Prices,
) {
  const { all, one, write, atomic } = q;
  function totals(run?: string, period?: string) {
    const r = one(
      `SELECT COUNT(*) n,COALESCE(SUM(input),0) i,COALESCE(SUM(output),0) o,COALESCE(SUM(held),0) held,COALESCE(SUM(state='pending'),0) pending FROM attempts WHERE ${run ? "run=?" : "period=?"}`,
      run ?? period ?? month(),
    )!;
    const input = Number(r.i),
      output = Number(r.o),
      held = Number(r.held),
      limit = run ? runTokens : monthlyTokens;
    check(natural(input + output + held));
    return {
      attempts: Number(r.n),
      input,
      output,
      held,
      pending: Number(r.pending),
      remaining: Math.max(0, limit - input - output - held),
      limit,
    };
  }
  // One row per charge, including late settlements and outstanding submissions.
  function spending(run?: string, period?: string, group?: string) {
    check(prices);
    const p = period ?? (run || group ? "" : month());
    const r = one(
      `SELECT coalesce(sum(spent),0) spent,coalesce(sum(c.held),0) held FROM costs c JOIN attempts a USING(id) JOIN billing b USING(id)
 WHERE ${run ? "a.run=?" : group ? "b.grp=?" : "(a.period=? OR b.settled=? OR (c.held>0 AND a.state IN ('submitted','pending')))"}`,
      ...(run ? [run] : group ? [group] : [p, p]),
    )!;
    const limit = run
        ? prices.runMicros
        : group
          ? prices.groupMicros!
          : prices.monthlyMicros,
      spent = Number(r.spent),
      reserved = Number(r.held);
    check(natural(spent + reserved));
    return {
      spent,
      reserved,
      remaining: Math.max(0, limit - spent - reserved),
      limit,
    };
  }
  const owned = (id: string) =>
    one(
      `SELECT a.*,c.spent,c.held moneyHeld,c.inputRate,c.outputRate,b.* FROM attempts a JOIN runs r USING(run) LEFT JOIN costs c USING(id) LEFT JOIN billing b USING(id) WHERE a.id=? AND r.owner=?`,
      id,
      ownerKey,
    );
  function reserve(a: Attempt) {
    access(a.identity);
    atomic(() => {
      const period = month();
      check(
        named(a.id) &&
          named(a.run) &&
          [a.inputBytes, a.maxOutput, a.messageCount, a.images ?? 0].every(
            natural,
          ) &&
          a.maxOutput > 0,
      );
      const units =
        a.inputBytes +
        a.maxOutput +
        256 +
        32 * a.messageCount +
        16384 * (a.images ?? 0);
      check(
        natural(units) &&
          units <= totals(undefined, period).remaining &&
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
        period,
        units,
        units,
      );
      if (!prices) return;
      const rate = prices.rates.find(
          (r) => r.provider === a.provider && r.model === a.model,
        ),
        group = a.budgetGroup ?? a.run;
      check(rate && named(group));
      const fixed =
        (rate.requestMicros ?? 0) + (rate.imageMicros ?? 0) * (a.images ?? 0);
      check(natural(fixed));
      const hold = quote(
        units - a.maxOutput,
        a.maxOutput,
        rate.inputPerK,
        rate.outputPerK,
        fixed,
      );
      check(
        hold <= spending(undefined, period).remaining &&
          hold <= spending(a.run).remaining &&
          (prices.groupMicros === undefined ||
            hold <= spending(undefined, period, group).remaining),
      );
      write(
        "INSERT INTO costs(id,inputRate,outputRate,held) VALUES(?,?,?,?)",
        a.id,
        rate.inputPerK,
        rate.outputPerK,
        hold,
      );
      write(
        "INSERT INTO billing(id,provider,model,service,grp,pricing,estimate,fixed,createdMs) VALUES(?,?,?,?,?,?,?,?,?)",
        a.id,
        a.provider,
        a.model,
        rate.service ?? a.provider,
        group,
        rate.settlement ?? "estimate",
        hold,
        fixed,
        Date.now(),
      );
    });
  }
  function evidence(id: string, e: Evidence, final: boolean, confirm = false) {
    const r = owned(id);
    check(
      r &&
        (confirm
          ? r.state === "pending"
          : r.state === "submitted" || (final && r.state === "reserved")),
    );
    check(["possible", "reported", "none"].includes(e.charge));
    const old: Evidence = r.evidence
      ? JSON.parse(String(r.evidence))
      : { charge: "possible" };
    if (e.generation !== undefined) check(named(e.generation));
    const generation = e.generation ?? old.generation ?? null;
    const input = e.usage?.input ?? old.usage?.input ?? null,
      output = e.usage?.output ?? old.usage?.output ?? null;
    check(
      (input === null || natural(input)) &&
        (output === null || natural(output)),
    );
    const known = input !== null && output !== null;
    const cost = e.usage?.cost ?? old.usage?.cost;
    let conflict = e.conflict ?? (confirm ? undefined : old.conflict);
    if (old.generation && generation !== old.generation)
      conflict = "generation";
    if (!confirm && old.generation) {
      for (const k of ["input", "output", "cached", "reasoning"] as const) {
        const before = old.usage?.[k],
          after = e.usage?.[k];
        if (before != null && after != null && before > after)
          conflict = "decreased-" + k;
      }
    }
    if (
      !confirm &&
      ((old.actualModel &&
        e.actualModel &&
        old.actualModel !== e.actualModel) ||
        (old.supplier && e.supplier && old.supplier !== e.supplier))
    )
      conflict = "route";
    if (
      !confirm &&
      old.usage?.cost &&
      cost &&
      (old.usage.cost.currency !== cost.currency ||
        old.usage.cost.amount !== cost.amount)
    )
      conflict = "cost";
    const free =
      r.state === "reserved" ||
      (e.charge === "none" &&
        named(e.proof) &&
        (!generation || confirm) &&
        !conflict);
    let linked: string | null = null;
    let paid: number | null = null;
    if (r.spent != null) {
      if (generation)
        write("UPDATE billing SET generation=? WHERE id=?", generation, id);
      if (final && !free) {
        if (cost && cost.currency === "USD") {
          if (r.pricing === "reported" && !generation)
            conflict = "missing-generation";
          paid = micros(cost);
        } else if (cost) conflict = "currency";
        else if (known && r.pricing === "estimate")
          paid = quote(
            input,
            output,
            Number(r.inputRate),
            Number(r.outputRate),
            Number(r.fixed),
          );
        if (generation) {
          const other = one(
            `SELECT a.id,a.input,a.output,c.spent,b.model,a.state,a.evidence,r.owner FROM billing b JOIN costs c USING(id) JOIN attempts a USING(id) JOIN runs r USING(run)
 WHERE b.service=? AND b.generation=? AND b.id<>? AND b.linked IS NULL AND a.state<>'released' ORDER BY a.rowid LIMIT 1`,
            r.service!,
            generation,
            id,
          );
          if (other) {
            const prior: Evidence = JSON.parse(String(other.evidence ?? "{}"));
            if (
              other.owner === ownerKey &&
              other.state === "finished" &&
              known &&
              other.input === input &&
              other.output === output &&
              other.model === r.model &&
              prior.usage?.cached === e.usage?.cached &&
              prior.usage?.reasoning === e.usage?.reasoning &&
              prior.actualModel === e.actualModel &&
              prior.supplier === e.supplier &&
              paid === other.spent &&
              cost &&
              cost.amount === prior.usage?.cost?.amount &&
              cost.currency === prior.usage.cost.currency &&
              !conflict
            )
              linked = String(other.id);
            else conflict = "duplicate-generation";
          }
        }
      }
      if (final)
        write(
          "UPDATE costs SET held=?,spent=? WHERE id=?",
          free || (!conflict && paid !== null) ? 0 : r.moneyHeld!,
          free || linked || conflict ? 0 : (paid ?? 0),
          id,
        );
    }
    const settled = !conflict && (r.spent == null || paid !== null) && known;
    if (confirm) check(!conflict && (free || settled));
    if (final && r.spent != null)
      write(
        "UPDATE billing SET settled=?,linked=? WHERE id=?",
        !free && !conflict && paid !== null ? month() : null,
        linked,
        id,
      );
    const held =
      free || linked || (known && !conflict)
        ? 0
        : Math.max(0, Number(r.reserved) - (input ?? 0) - (output ?? 0));
    const next = final
      ? free
        ? "released"
        : settled
          ? "finished"
          : "pending"
      : "submitted";
    const merged = {
      ...old,
      ...e,
      ...(generation && { generation }),
      conflict,
      usage: {
        cached: null,
        reasoning: null,
        ...old.usage,
        ...e.usage,
        input,
        output,
        cost: cost ?? null,
      },
    };
    write(
      "UPDATE attempts SET state=?,held=?,input=?,output=?,evidence=? WHERE id=?",
      next,
      held,
      linked ? 0 : input,
      linked ? 0 : output,
      JSON.stringify(merged),
      id,
    );
  }
  const accounting: Accounting = {
    async reserve(a) {
      reserve(a);
    },
    async submit(id) {
      check(owned(id));
      write(
        "UPDATE attempts SET state='submitted' WHERE id=? AND state='reserved'",
        id,
      );
    },
    async observe(id, e) {
      atomic(() => evidence(id, e, false));
    },
    async finish(id, e) {
      atomic(() => evidence(id, e, true));
    },
  };
  return {
    totals,
    spending,
    accounting,
    ledger: {
      report(
        w: Identity,
        filter: {
          run?: string;
          pending?: boolean;
          before?: number;
          limit?: number;
        } = {},
      ) {
        access(w);
        const {
          run,
          pending,
          before = Number.MAX_SAFE_INTEGER,
          limit = 100,
        } = filter;
        check(natural(before) && natural(limit) && limit <= 500);
        return all(
          `SELECT a.rowid cursor,a.id,a.run,a.period,a.state,a.input,a.output,a.held tokenHold,a.evidence,b.provider,b.model,b.service,b.grp budgetGroup,b.pricing,b.estimate,b.generation,b.linked,b.settled,b.createdMs,c.held reserved,c.spent
 FROM attempts a JOIN runs r USING(run) LEFT JOIN billing b USING(id) LEFT JOIN costs c USING(id)
 WHERE r.owner=? AND (? IS NULL OR a.run=?) AND (?=0 OR a.state='pending') AND a.rowid<? ORDER BY a.rowid DESC LIMIT ?`,
          ownerKey,
          run ?? null,
          run ?? null,
          pending ? 1 : 0,
          before,
          limit,
        ).map((r) => ({
          ...r,
          evidence: r.evidence
            ? (JSON.parse(String(r.evidence)) as Evidence)
            : null,
          adjustments: all(
            "SELECT * FROM adjustments WHERE id=? ORDER BY rowid",
            r.id!,
          ),
        })) as ChargeRecord[];
      },
      reconcile(w: Identity, id: string, e: Evidence) {
        access(w);
        atomic(() => {
          const prior = one(
            "SELECT evidence FROM confirmations WHERE id=?",
            id,
          );
          if (prior) {
            check(owned(id) && prior.evidence === JSON.stringify(e));
            return;
          }
          const r = owned(id);
          check(
            r &&
              r.spent != null &&
              r.generation &&
              r.generation === e.generation &&
              !e.conflict,
          );
          check(
            (e.charge === "reported" &&
              e.usage?.cost &&
              e.usage.input != null &&
              e.usage.output != null) ||
              (e.charge === "none" && named(e.proof)),
          );
          evidence(id, e, true, true);
          write(
            "INSERT INTO confirmations VALUES(?,?,?,?)",
            id,
            w.principal,
            JSON.stringify(e),
            Date.now(),
          );
        });
      },
      adjust(
        w: Identity,
        id: string,
        op: string,
        reason: string,
        actualMicros: number,
      ) {
        access(w);
        check(named(reason) && named(op) && natural(actualMicros));
        atomic(() => {
          const r = owned(id);
          check(r && r.spent != null && !r.linked);
          const prev = one("SELECT * FROM adjustments WHERE op=?", op);
          if (prev) {
            check(
              prev.id === id &&
                prev.actor === w.principal &&
                prev.reason === reason &&
                prev.actual === actualMicros,
            );
            return;
          }
          check(["finished", "pending", "released"].includes(String(r.state)));
          write(
            "INSERT INTO adjustments VALUES(?,?,?,?,?,?,?,?)",
            op,
            id,
            w.principal,
            reason,
            r.spent,
            r.moneyHeld!,
            actualMicros,
            Date.now(),
          );
          write("UPDATE costs SET spent=?,held=0 WHERE id=?", actualMicros, id);
          write("UPDATE billing SET settled=? WHERE id=?", month(), id);
          write("UPDATE attempts SET state='finished' WHERE id=?", id);
        });
      },
    },
  };
}
