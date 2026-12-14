import { isDeepStrictEqual } from "node:util";
import type { Identity, Evidence, Attempt, Accounting } from "hargeness";
import { check, named, natural, month, type Queries } from "./database.js";
import type { ChargeRecord, Prices } from "@hargeness/service-runtime";
import { mergeEvidence, micros, sameReceipt } from "./evidence.js";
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
 UPDATE billing SET generation=(
   SELECT json_extract(a.evidence,'$.generation') FROM attempts a WHERE a.id=billing.id
 ) WHERE generation IS NULL AND id IN (
   SELECT id FROM attempts WHERE json_valid(evidence)
   AND json_type(evidence,'$.generation')='text' AND length(trim(json_extract(evidence,'$.generation'))) BETWEEN 1 AND 512
 );
 CREATE INDEX IF NOT EXISTS adjustments_by_id ON adjustments(id);
 -- Older adjustments also marked releases finished. Require evidence of an
 -- outstanding submission, but a partial count can consume the entire hold.
 UPDATE attempts AS a SET state='pending'
 WHERE a.state='finished' AND a.id IN (SELECT id FROM adjustments)
   AND (a.input IS NULL OR a.output IS NULL OR json_extract(a.evidence,'$.conflict') IS NOT NULL)
   AND NOT EXISTS (SELECT 1 FROM confirmations WHERE id=a.id)
   AND EXISTS (
     SELECT 1 FROM billing b WHERE b.id=a.id AND b.linked IS NULL
       AND (a.held>0 OR (
         (b.generation IS NOT NULL OR a.input IS NOT NULL OR a.output IS NOT NULL)
         AND NOT (json_extract(a.evidence,'$.charge') IS 'none'
                  AND json_extract(a.evidence,'$.proof') IS NOT NULL)
       ))
   );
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
      `SELECT a.*,c.spent,c.held moneyHeld,c.inputRate,c.outputRate,b.service,b.generation,b.linked,b.fixed,b.pricing,b.settled,b.model,EXISTS(SELECT 1 FROM adjustments WHERE id=a.id) adjusted FROM attempts a JOIN runs r USING(run) LEFT JOIN costs c USING(id) LEFT JOIN billing b USING(id) WHERE a.id=? AND r.owner=?`,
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
  type Row = NonNullable<ReturnType<typeof owned>>;
  function receipt(r: Row): Evidence {
    return r.evidence ? JSON.parse(String(r.evidence)) : { charge: "possible" };
  }

  // Only monetary settlements can be canonical. In-flight observations
  // never veto the first settlement. BEGIN IMMEDIATE serializes the election.
  function canonical(r: Row, e: Evidence) {
    if (!r.service || !e.generation) return null;
    return one(
      `SELECT a.id,a.evidence,a.state,b.model,r.owner
       FROM billing b JOIN attempts a USING(id) JOIN runs r USING(run)
       WHERE b.service=? AND b.generation=? AND b.id<>? AND b.linked IS NULL
       AND b.settled IS NOT NULL ORDER BY a.rowid LIMIT 1`,
      r.service,
      e.generation,
      r.id!,
    );
  }

  function recordUsage(
    r: Row,
    e: Evidence,
    state: ChargeRecord["state"],
    linked = false,
  ) {
    const input = e.usage?.input ?? null,
      output = e.usage?.output ?? null;
    const known = input !== null && output !== null && !e.conflict;
    const held =
      state === "released" || linked || known
        ? 0
        : Math.max(0, Number(r.reserved) - (input ?? 0) - (output ?? 0));
    write(
      "UPDATE attempts SET state=?,held=?,input=?,output=?,evidence=? WHERE id=?",
      state,
      held,
      linked ? 0 : input,
      linked ? 0 : output,
      JSON.stringify(e),
      r.id!,
    );
  }

  function evidence(
    id: string,
    next: Evidence,
    step: "observe" | "finish" | "confirm",
  ) {
    const r = owned(id);
    check(r);
    const confirm = step === "confirm";
    // Core also calls finish after a refused submit. Nothing was sent.
    if (step === "finish" && r.state === "released" && r.evidence === null)
      return;
    check(
      confirm
        ? r.state === "pending"
        : r.state === "submitted" ||
            (step === "finish" && r.state === "reserved"),
    );
    const e = mergeEvidence(receipt(r), next, confirm);
    if (e.generation && r.spent != null)
      write("UPDATE billing SET generation=? WHERE id=?", e.generation, id);
    if (step === "observe") {
      recordUsage(r, e, "submitted");
      return;
    }
    const free =
      r.state === "reserved" ||
      (e.charge === "none" &&
        named(e.proof) &&
        (!e.generation || confirm) &&
        !e.conflict);
    const input = e.usage?.input,
      output = e.usage?.output;
    const known = input != null && output != null;
    const priced = r.spent != null;
    const adjusted = !!r.adjusted;
    let linked: string | null = null;
    let paid: number | null = null;
    if (priced && !free && !e.conflict) {
      if (r.pricing === "reported" && e.usage?.cost && !e.generation)
        e.conflict = "missing-generation";
      else if (e.usage?.cost) paid = micros(e.usage.cost);
      else if (known && r.pricing === "estimate")
        paid = quote(
          input,
          output,
          Number(r.inputRate),
          Number(r.outputRate),
          Number(r.fixed),
        );
      const other = canonical(r, e);
      if (other) {
        if (
          !adjusted &&
          other.owner === ownerKey &&
          other.state === "finished" &&
          other.model === r.model &&
          sameReceipt(receipt(other), e)
        ) {
          linked = String(other.id);
        } else e.conflict = "duplicate-generation";
      }
    }
    const usageFinal = known && !e.conflict;
    const moneyFinal = !priced || adjusted || (paid !== null && !e.conflict);
    if (confirm)
      check(
        !e.conflict &&
          (free
            ? !adjusted || (r.spent === 0 && usageFinal)
            : usageFinal && moneyFinal),
      );
    if (priced && !adjusted) {
      write(
        "UPDATE costs SET held=?,spent=? WHERE id=?",
        free || moneyFinal ? 0 : r.moneyHeld!,
        free || linked || !moneyFinal ? 0 : paid!,
        id,
      );
      write(
        "UPDATE billing SET settled=?,linked=? WHERE id=?",
        !free && moneyFinal && !linked ? (r.settled ?? month()) : null,
        linked,
        id,
      );
    }
    // An invoice is final independently of token usage. Confirmation of
    // usage must not rewrite its value or move it to another month.
    const state =
      free && !adjusted
        ? "released"
        : (usageFinal || free) && moneyFinal
          ? "finished"
          : "pending";
    recordUsage(r, e, state, !!linked);
  }
  const accounting: Accounting = {
    async reserve(a) {
      reserve(a);
    },
    async submit(id) {
      const accepted = atomic(() => {
        const r = owned(id);
        check(r && r.state === "reserved");
        if (r.moneyHeld != null) {
          const period = month();
          if (
            period !== r.period &&
            Number(r.moneyHeld) > spending(undefined, period).remaining
          ) {
            write("UPDATE costs SET held=0 WHERE id=?", id);
            write("UPDATE attempts SET held=0,state='released' WHERE id=?", id);
            return false;
          }
        }
        write(
          "UPDATE attempts SET state='submitted' WHERE id=? AND state='reserved'",
          id,
        );
        return true;
      });
      check(accepted);
    },
    async observe(id, e) {
      atomic(() => evidence(id, e, "observe"));
    },
    async finish(id, e) {
      atomic(() => evidence(id, e, "finish"));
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
        ).map((r) => {
          const adjustments = all(
            "SELECT * FROM adjustments WHERE id=? ORDER BY rowid",
            r.id!,
          );
          const e = r.evidence ? receipt(r) : null;
          // Legacy adjust also overwrote "released". With neither counter
          // observed, a submitted request would still hold its full budget.
          const legacyRelease =
            r.state === "finished" &&
            adjustments.length > 0 &&
            !e?.conflict &&
            ((e?.charge === "none" && named(e.proof)) ||
              (!r.generation &&
                r.input == null &&
                r.output == null &&
                r.tokenHold === 0 &&
                e?.charge !== "reported" &&
                adjustments[0]!.held === 0 &&
                adjustments[0]!.previous === 0));
          const usageState = r.linked
            ? "linked"
            : (r.state === "released" || legacyRelease) &&
                (r.input == null || r.output == null)
              ? "released"
              : r.input != null && r.output != null && !e?.conflict
                ? "measured"
                : "pending";
          const moneyState = adjustments.length
            ? "adjusted"
            : r.spent == null
              ? "unpriced"
              : r.linked
                ? "linked"
                : r.state === "released"
                  ? "released"
                  : !r.settled
                    ? "pending"
                    : e?.usage?.cost
                      ? "reported"
                      : "estimated";
          return { ...r, evidence: e, adjustments, usageState, moneyState };
        }) as ChargeRecord[];
      },
      reconcile(w: Identity, id: string, e: Evidence) {
        access(w);
        atomic(() => {
          const prior = one(
            "SELECT evidence FROM confirmations WHERE id=?",
            id,
          );
          if (prior) {
            check(
              owned(id) &&
                isDeepStrictEqual(JSON.parse(String(prior.evidence)), e),
            );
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
            (e.charge === "reported" && e.usage != null) ||
              (e.charge === "none" && named(e.proof)),
          );
          if (r.state === "finished") {
            check(
              e.charge === "reported" &&
                sameReceipt(receipt(r), mergeEvidence(receipt(r), e, true)),
            );
            return;
          }
          evidence(id, e, "confirm");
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
          if (r.state === "released") return;
          const outstanding =
            r.state === "pending" &&
            (r.input == null || r.output == null || receipt(r).conflict);
          write(
            "UPDATE attempts SET state=? WHERE id=?",
            outstanding ? "pending" : "finished",
            id,
          );
        });
      },
    },
  };
}
