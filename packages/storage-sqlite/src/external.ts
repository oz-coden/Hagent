import { randomUUID } from "node:crypto";
import type { Identity, Context, External } from "hargeness";
import { check, named, natural, type Queries } from "./database.js";

import type { PendingService, ServiceLimit } from "@hargeness/service-runtime";
// A known minimum is part of the tool contract. Variable usage may be zero.
function reservation(x: ServiceLimit, minimumUnits = 0) {
  const hold =
    x.requestMicros + x.unitMicros * Math.max(minimumUnits, x.maxUnits);
  check(natural(minimumUnits) && natural(hold));
  return hold;
}
export function setupExternal({ db }: Queries, limits: ServiceLimit[]) {
  const ids = new Set<string>();
  for (const x of limits) {
    check(
      named(x.service) &&
        !ids.has(x.service) &&
        [
          x.minute,
          x.day,
          x.principalDay,
          x.scopeDay,
          x.taskDay,
          x.month,
          x.monthlyMicros,
          x.requestMicros,
          x.unitMicros,
          x.maxUnits,
        ].every(natural),
    );
    reservation(x);
    ids.add(x.service);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS service_calls(
 ticket TEXT PRIMARY KEY, owner TEXT, service TEXT, run TEXT, principal TEXT, scope TEXT, task TEXT,
 atMs INTEGER, day TEXT, period TEXT, state TEXT, units INTEGER, base INTEGER, rate INTEGER, held INTEGER, spent INTEGER,
 resolved TEXT, proof TEXT);
 CREATE INDEX IF NOT EXISTS service_time ON service_calls(service,atMs);
 CREATE INDEX IF NOT EXISTS service_period ON service_calls(service,period);`);
}
export function services(
  { one, all, write, atomic }: Queries,
  owner: string,
  access: (w: Identity) => void,
  limits: ServiceLimit[],
  allow?: (service: string, c: Context) => boolean,
) {
  function usage(service: string, period: string) {
    const r = one(
      `SELECT coalesce(sum(period=?),0) calls,coalesce(sum(spent),0) spent,coalesce(sum(held),0) reserved,coalesce(sum(CASE WHEN period=? THEN units END),0) units,coalesce(sum(state IN ('active','pending')),0) pending
 FROM service_calls WHERE service=? AND (period=? OR resolved=? OR held>0)`,
      period,
      period,
      service,
      period,
      period,
    )!;
    const spent = Number(r.spent),
      reserved = Number(r.reserved);
    check(natural(spent + reserved));
    return {
      calls: Number(r.calls),
      spent,
      reserved,
      units: Number(r.units),
      pending: Number(r.pending),
    };
  }
  const external: External = {
    async take(service, c, minimumUnits) {
      c.signal.throwIfAborted();
      const limit = limits.find((x) => x.service === service);
      check(
        limit &&
          [c.scope, c.principal, c.audience, c.run].every(named) &&
          (c.task === undefined || named(c.task)),
      );
      if (allow) check(allow(service, c) === true);
      else access(c);
      return atomic(() => {
        c.signal.throwIfAborted();
        const now = Date.now(),
          day = new Date(now).toISOString().slice(0, 10),
          period = day.slice(0, 7);
        const r = one(
          `SELECT count(*) n, coalesce(sum(day=?),0) d, coalesce(sum(day=? AND principal=?),0) p, coalesce(sum(day=? AND scope=?),0) s,
 coalesce(sum(day=? AND task IS ?),0) t FROM service_calls WHERE service=? AND period=?`,
          day,
          day,
          c.principal,
          day,
          c.scope,
          day,
          c.task ?? null,
          service,
          period,
        )!;
        const minute = one(
          "SELECT count(*) n FROM service_calls WHERE service=? AND atMs>=?",
          service,
          now - 60000,
        )!;
        check(
          Number(minute.n) < limit.minute &&
            Number(r.n) < limit.month &&
            Number(r.d) < limit.day &&
            Number(r.p) < limit.principalDay &&
            Number(r.s) < limit.scopeDay &&
            Number(r.t) < limit.taskDay,
        );
        const { spent, reserved } = usage(service, period);
        const hold = reservation(limit, minimumUnits);
        check(hold <= limit.monthlyMicros - spent - reserved);
        const id = randomUUID();
        write(
          `INSERT INTO service_calls(ticket,owner,service,run,principal,scope,task,atMs,day,period,state,base,rate,held,spent)
 VALUES(?,?,?,?,?,?,?,?,?,?,'active',?,?,?,0)`,
          id,
          owner,
          service,
          c.run,
          c.principal,
          c.scope,
          c.task ?? null,
          now,
          day,
          period,
          limit.requestMicros,
          limit.unitMicros,
          hold,
        );
        return id;
      });
    },
    async finish(ticket, status, units) {
      atomic(() => {
        const r = one(
          "SELECT * FROM service_calls WHERE ticket=? AND owner=? AND state='active'",
          ticket,
          owner,
        );
        check(
          r &&
            ["ok", "failed", "interrupted"].includes(status) &&
            (units === null || natural(units)),
        );
        const pending =
          status === "interrupted" ||
          (status === "ok" && units === null && r.rate !== 0);
        const amount =
          pending || status === "failed"
            ? 0
            : Number(r.base) + Number(r.rate) * (units ?? 0);
        check(natural(amount));
        write(
          "UPDATE service_calls SET state=?,units=?,held=?,spent=? WHERE ticket=?",
          pending ? "pending" : status,
          units,
          pending ? r.held! : 0,
          amount,
          ticket,
        );
      });
    },
  };
  return {
    external,
    services: {
      report(w: Identity) {
        access(w);
        const period = new Date().toISOString().slice(0, 7);
        return limits.map((l) => ({
          service: l.service,
          limit: l.monthlyMicros,
          month: l.month,
          ...usage(l.service, period),
        }));
      },
      pending(w: Identity) {
        access(w);
        return all(
          "SELECT ticket,service,run,atMs,held FROM service_calls WHERE owner=? AND state='pending' ORDER BY rowid",
          owner,
        ) as PendingService[];
      },
      resolve(
        w: Identity,
        ticket: string,
        actualMicros: number,
        proof: string,
      ) {
        access(w);
        check(named(proof) && natural(actualMicros));
        atomic(() => {
          const old = one(
            "SELECT * FROM service_calls WHERE ticket=? AND owner=?",
            ticket,
            owner,
          );
          check(old);
          if (old.state === "resolved") {
            check(old.spent === actualMicros && old.proof === proof);
            return;
          }
          check(old.state === "pending");
          write(
            "UPDATE service_calls SET state='resolved',resolved=?,held=0,spent=?,proof=? WHERE ticket=?",
            new Date().toISOString().slice(0, 7),
            actualMicros,
            proof,
            ticket,
          );
        });
      },
    },
  };
}
