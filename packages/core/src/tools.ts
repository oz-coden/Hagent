import type {
  Message,
  Call,
  Plan,
  Context,
  Outcome,
  Request,
  Descriptor,
  Tool,
} from "./types.js";
import { Clock } from "./clock.js";
import { Actions, permission, skip, success } from "./actions.js";
import type { Config, Entry } from "./registry.js";
import { freeze, parse, Stop } from "./guard.js";

function plan(t: Tool, normalized = {}): Plan {
  return freeze({
    tool: t.name,
    version: t.version,
    effect: t.effect,
    resource: t.name,
    family: t.name,
    normalized,
  });
}
export async function select(
  d: Config,
  entries: Map<string, Entry>,
  r: Request,
  c: Context,
  clock: Clock,
) {
  const tools: Descriptor[] = [];
  for (const { tool: t } of entries.values()) {
    if (
      ((!r.identity || r.pureOnly) && t.effect !== "pure") ||
      (r.visible && !r.visible.includes(t.name))
    )
      continue;
    if ((await permission(d, plan(t), c, "select", clock)) === "allow")
      tools.push({ name: t.name, input: t.input, description: t.description });
  }
  return tools;
}
function body(x: Outcome, name: string, left: number) {
  const full = JSON.stringify(
    x.kind === "ok" || (x.kind === "failed" && x.value)
      ? x.value
      : x.kind === "unstarted"
        ? { error: x.code }
        : { error: "failed" },
  );
  if (full.length <= left) return full;
  const mark = JSON.stringify({ truncated: true });
  if (mark.length > left) return "";
  const short = (n: number) =>
    JSON.stringify({
      source: name,
      truncated: true,
      text: full.slice(0, n).replace(/[\uD800-\uDBFF]$/, ""),
    });
  if (short(0).length > left) return mark;
  let lo = 0,
    hi = left;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (short(mid).length <= left) lo = mid;
    else hi = mid - 1;
  }
  return short(lo);
}
export class Batch {
  rounds = 0;
  calls = 0;
  units = 0;
  private halted = false;
  constructor(
    private d: Config,
    private entries: Map<string, Entry>,
    private actions: Actions,
    private c: Context,
    private clock: Clock,
  ) {}
  available() {
    const l = this.d.limits;
    return (
      !this.halted &&
      this.rounds < l.rounds &&
      this.calls < l.calls &&
      this.units < l.resultUnits &&
      l.batch > 0 &&
      l.itemUnits > 0
    );
  }
  private async one(
    call: Call,
    allowed: boolean,
  ): Promise<Outcome | "withheld"> {
    const entry = this.entries.get(call.name);
    if (!entry || !allowed) return skip("denied");
    const t = entry.tool;
    let input;
    try {
      input = parse(call.argumentsJson);
      if (!entry.input(input)) return skip("invalid");
    } catch {
      return skip("invalid");
    }
    const timer = new Clock(
      this.clock.busy,
      this.clock,
      t.timeoutMs ?? this.d.limits.toolMs,
    );
    const c = Object.freeze({ ...this.c, signal: timer.signal });
    try {
      let result: Outcome, p: Plan | undefined;
      if (t.invoke) {
        p = plan(t, input);
        for (const stage of ["prepare", "commit"] as const) {
          const decision = await permission(this.d, p, c, stage, timer);
          if (decision !== "allow")
            return skip(decision === "deny" ? "denied" : "temporary");
        }
        try {
          result = {
            kind: "ok",
            value: success(await timer.wait(() => t.invoke(input, c)), entry),
          };
        } catch {
          return { kind: "failed", code: "local", noEffectProof: "local" };
        }
      } else {
        const action = await this.actions.execute(
          entry,
          t,
          input,
          call.id,
          c,
          timer,
        );
        result = action.result;
        p = action.plan;
      }
      if (
        (result.kind === "ok" || (result.kind === "failed" && result.value)) &&
        (!p || (await permission(this.d, p, c, "reveal", timer)) !== "allow")
      )
        return "withheld";
      return result;
    } catch {
      return "withheld";
    } finally {
      // The worker can finish waiting before the underlying Tool settles.
      // Keep its lane leased and finish this Run with generation only.
      if (timer.unsettled) this.halted = true;
      timer.close();
    }
  }
  async run(
    calls: readonly Call[],
    tools: Descriptor[],
    event: (status: Outcome["kind"]) => Promise<void>,
  ) {
    this.rounds++;
    const l = this.d.limits,
      count = Math.min(calls.length, l.batch, l.calls - this.calls);
    this.calls += count;
    const values: Array<Outcome | "withheld"> = calls.map(() => skip("limit"));
    let next = 0;
    const worker = async () => {
      while (next < count && !this.halted && !this.actions.pending) {
        this.clock.check();
        const i = next++,
          call = calls[i]!;
        values[i] = await this.one(
          call,
          tools.some((t) => t.name === call.name),
        );
      }
    };
    const workers = await Promise.allSettled(
      Array.from({ length: Math.min(l.parallel, count) }, worker),
    );
    this.clock.check();
    if (this.actions.pending) throw new Stop("operation", "pending");
    if (workers.some((w) => w.status === "rejected")) throw new Stop("tool");
    const messages: Message[] = [];
    for (const [i, x] of values.entries()) {
      const call = calls[i]!,
        status = x === "withheld" ? x : x.kind;
      const text =
        x === "withheld"
          ? ""
          : body(
              x,
              call.name,
              Math.min(l.itemUnits, l.resultUnits - this.units),
            );
      this.units += text.length;
      messages.push({ role: "tool", id: call.id, status, body: text });
      if (status !== "withheld") await event(status);
    }
    return messages;
  }
}
