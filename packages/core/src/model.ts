import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  Request,
  Resources,
  Identity,
  Context,
  ModelInput,
  Evidence,
  Reply,
  Route,
  Features,
  Usage,
  Continuation,
  Message,
  Choice,
  Descriptor,
  Result,
  Summary,
  Outcome,
} from "./types.js";
import {
  check,
  valid,
  nat,
  freeze,
  blocks,
  validateMessages,
  Stop,
} from "./guard.js";
import { Clock, observer, settle } from "./clock.js";
import { routeId, type Config, type Entry } from "./registry.js";
import { Batch, select } from "./tools.js";
import { Actions } from "./actions.js";

function merge(old: Evidence, e: Evidence) {
  check(["possible", "none", "reported"].includes(e.charge));
  const next = { ...old };
  for (const k of ["generation", "actualModel", "supplier", "proof"] as const) {
    if (e[k] === undefined) continue;
    check(valid(e[k]) && e[k].length <= 512);
    if (
      k === "generation" &&
      old.generation &&
      old.generation !== e.generation
    ) {
      old.conflict = e.generation!;
      throw new Stop("conflict", "pending");
    }
    next[k] = e[k]!;
  }
  if (
    e.charge === "reported" ||
    (old.charge !== "reported" && (e.charge !== "none" || e.proof))
  )
    next.charge = e.charge;
  Object.assign(old, next);
  const u = e.usage;
  if (u !== undefined) {
    const usage: Usage = {
      input: null,
      output: null,
      cached: null,
      reasoning: null,
      cost: null,
      ...old.usage,
    };
    for (const k of ["input", "output", "cached", "reasoning"] as const) {
      if (u[k] !== null) {
        check(nat(u[k]));
        // Counters for one generation are cumulative. A lower value cannot
        // silently release a reservation already supported by higher usage.
        if (old.generation && usage[k] !== null && u[k] < usage[k]) {
          old.conflict = "decreased-" + k;
          throw new Stop("conflict", "pending");
        }
        usage[k] = u[k];
      }
    }
    if (u.cost !== null) {
      check(
        /^[A-Z]{3}$/.test(u.cost.currency) &&
          typeof u.cost.amount === "string" &&
          /^\d+(\.\d+)?$/.test(u.cost.amount),
      );
      usage.cost = { currency: u.cost.currency, amount: u.cost.amount };
    }
    if (u.details)
      usage.details = Object.fromEntries(
        Object.entries(u.details).filter(
          ([k, v]) =>
            ["audio", "image", "text", "accepted", "rejected"].includes(k) &&
            nat(v),
        ),
      );
    old.usage = usage;
  }
}

type Callbacks = {
  attempt: () => Promise<void>;
  tool: (s: Outcome["kind"]) => Promise<void>;
};
type Trace = { id: string; route: string; evidence: Evidence };
export class Loop {
  private index = 0;
  private prior: Continuation | undefined;
  private shown = false;
  private sendText;
  private attempts: Trace[] = [];
  private batch: Batch;
  constructor(
    private d: Config,
    private r: Request,
    private entries: Map<string, Entry>,
    private resources: Resources,
    private who: Identity,
    private c: Context,
    private clock: Clock,
    private actions: Actions,
    private cooling: Map<string, number>,
    private events: Callbacks,
    private summary: Summary,
  ) {
    this.sendText = r.onText && observer(r.onText);
    this.batch = new Batch(d, entries, actions, c, clock);
    this.summary.attempts = this.attempts;
  }
  private release() {
    const prior = this.prior;
    this.prior = undefined;
    if (prior)
      try {
        this.d.routes[this.index]?.provider.dispose?.(prior);
      } catch {}
  }
  private advance(code: string) {
    if (
      this.shown ||
      this.prior ||
      this.actions.attempted ||
      this.r.choice !== undefined ||
      this.index + 1 >= this.d.routes.length ||
      this.batch.rounds
    )
      throw new Stop(code);
    this.index++;
  }
  private async attempt(route: Route, input: ModelInput) {
    const { accounting, records } = this.resources,
      id = input.attempt,
      c = this.c;
    const evidence: Evidence = { charge: "none" },
      label = routeId(route);
    this.attempts.push({ id, route: label, evidence });
    await this.events.attempt();
    const meta = {
      id,
      provider: route.provider.id,
      model: route.model,
      run: c.run,
      identity: this.who,
      budgetGroup: c.budgetGroup,
      ...(c.task && { task: c.task }),
      inputBytes: Buffer.byteLength(
        JSON.stringify([input.instructions, input.messages, input.tools]),
      ),
      messageCount: input.messages.length,
      images: input.messages.flatMap((m) =>
        m.role === "tool" ? [] : m.content.filter((b) => b.kind === "image"),
      ).length,
      maxOutput: input.maxOutput,
    };
    if (accounting) {
      try {
        await this.clock.wait(() => accounting.reserve(meta));
      } catch {
        this.clock.check();
        throw new Stop("reservation");
      }
    }
    const timer = new Clock(
      this.clock.busy,
      this.clock,
      this.d.limits.requestMs,
    );
    let live = true,
      broken = false,
      bytes = 0;
    const snapshot = () => freeze(structuredClone(evidence));
    const observe = async (e: Evidence) => {
      if (!live) return;
      if (broken) throw new Stop("evidence", "pending");
      try {
        merge(evidence, e);
        if (accounting)
          await timer.wait(() => accounting.observe(id, snapshot()));
        if (records?.usage)
          await timer.wait(() => records.usage!(c.run, id, label, snapshot()));
      } catch (error) {
        broken = true;
        throw error;
      }
    };
    try {
      if (this.r.authorizeHistory)
        check((await timer.wait(this.r.authorizeHistory)) === true, "revoked");
      evidence.charge = "possible";
      if (accounting) await timer.wait(() => accounting.submit(id));
      if (this.prior) check(this.prior.expiresMs > Date.now(), "expired");
      const reply = await timer.wait(() =>
        route.provider.request(input, {
          signal: timer.signal,
          observe,
          delta: (s) => {
            if (!live || !this.sendText || timer.signal.aborted || !s) return;
            bytes += Buffer.byteLength(s);
            if (bytes > 2097152) {
              timer.cancel(new Stop("limit"));
              return;
            }
            this.shown = true;
            this.sendText(s);
          },
        }),
      );
      timer.check();
      await observe(reply.evidence);
      if (broken) throw new Stop("evidence", "pending");
      return reply;
    } catch (e) {
      if (broken) throw new Stop("evidence", "pending");
      timer.check();
      throw e instanceof Stop ? e : new Stop("interrupted");
    } finally {
      live = false;
      timer.close();
      const results = await Promise.allSettled([
        ...(accounting
          ? [settle(this.clock, () => accounting.finish(id, snapshot()))]
          : []),
        ...(records?.usage
          ? [
              settle(this.clock, () =>
                records.usage!(c.run, id, label, snapshot()),
              ),
            ]
          : []),
      ]);
      if (results.some((x) => x.status === "rejected"))
        throw new Stop("accounting", "pending");
    }
  }
  async run(messages: Message[]): Promise<Result> {
    const { d, r, clock, c } = this;
    let retry = 0;
    try {
      while (true) {
        clock.check();
        const ids = validateMessages(messages);
        const left = d.limits.attempts - this.attempts.length;
        check(left > 0, "attempts");
        const route = d.routes[this.index]!,
          label = routeId(route);
        if ((this.cooling.get(label) ?? 0) > performance.now()) {
          this.advance("rate");
          continue;
        }
        const f = route.provider.features(route.model);
        let tools: Descriptor[] =
          left > 1 && this.batch.available() && r.choice !== "none"
            ? await select(d, this.entries, r, c, clock)
            : [];
        const explicit = this.batch.rounds === 0 ? r.choice : undefined;
        if (!f.tools && !explicit) tools = [];
        const choice: Choice =
          explicit && explicit !== "auto"
            ? explicit
            : tools.length
              ? "auto"
              : "none";
        if (typeof choice === "object")
          check(
            tools.some((t) => t.name === choice.name),
            "unsupported",
          );
        if (choice === "required") check(tools.length, "unsupported");
        if (
          !supports(
            f,
            route,
            messages,
            tools,
            choice,
            d.retention,
            !!this.sendText,
          )
        ) {
          this.advance("unsupported");
          continue;
        }
        if (this.prior) check(this.prior.expiresMs > Date.now(), "expired");
        const input: ModelInput = {
          run: c.run,
          attempt: randomUUID(),
          instructions: d.instructions,
          model: route.model,
          messages: freeze([...messages]),
          tools: freeze(tools),
          choice,
          retention: freeze(d.retention),
          maxOutput: d.limits.maxOutput,
          stream: !!this.sendText,
          ...(route.options && { options: route.options }),
          ...(this.prior && { prior: this.prior }),
        };
        const reply = await this.attempt(route, Object.freeze(input));
        clock.check();
        if (reply.kind === "error") {
          const code = reply.code;
          check(
            [
              "auth",
              "policy",
              "unsupported",
              "rate",
              "transient",
              "invalid",
              "aborted",
              "unavailable",
            ].includes(code),
          );
          if (code === "rate") {
            const wait =
              nat(reply.retryAfterMs) && reply.retryAfterMs
                ? Math.min(reply.retryAfterMs, 3600000)
                : 60000;
            this.cooling.set(label, performance.now() + wait);
          }
          if (this.shown) throw new Stop("interrupted");
          if (code === "transient" && retry < d.retries && left > 1) {
            await clock.wait(() =>
              delay(250 * ++retry, undefined, { signal: c.signal }),
            );
            continue;
          }
          if (["rate", "unavailable", "transient"].includes(code) && left > 1) {
            this.advance(code);
            retry = 0;
            continue;
          }
          throw new Stop(code);
        }
        retry = 0;
        this.release();
        check(
          reply.kind === "turn" &&
            (!("role" in reply) || reply.role === "assistant") &&
            Array.isArray(reply.calls) &&
            reply.calls.length <= 64,
        );
        blocks(reply.content);
        const assistant: Message = freeze(
          structuredClone({
            role: "assistant" as const,
            content: reply.content,
            calls: reply.calls,
          }),
        );
        check(Buffer.byteLength(JSON.stringify(assistant)) <= 2097152);
        if (reply.finish === "calls") {
          check(
            tools.length &&
              choice !== "none" &&
              reply.calls.length > 0 &&
              (f.multiple || reply.calls.length === 1),
          );
          for (const call of assistant.calls) {
            check(
              valid(call.id) &&
                call.id.length <= 240 &&
                !ids.has(call.id) &&
                valid(call.name) &&
                typeof call.argumentsJson === "string" &&
                Object.keys(call).length === 3,
            );
            ids.add(call.id);
            if (typeof choice === "object") check(choice.name === call.name);
          }
          if (f.continuation !== "replay") {
            check(
              reply.next &&
                nat(reply.next.expiresMs) &&
                reply.next.expiresMs > Date.now() &&
                reply.next.handle != null,
              "expired",
            );
            this.prior = Object.freeze({ ...reply.next });
          } else check(reply.next === undefined);
          messages.push(
            assistant,
            ...(await this.batch.run(assistant.calls, tools, this.events.tool)),
          );
          continue;
        }
        check(
          (reply.finish === "stop" || reply.finish === "length") &&
            !reply.calls.length &&
            choice !== "required" &&
            typeof choice !== "object",
        );
        const text = assistant.content
          .map((b) => (b.kind === "text" ? b.text : ""))
          .join("");
        const assets = assistant.content.filter(
          (b): b is import("./types.js").Asset =>
            b.kind === "file" || b.kind === "image",
        );
        check(valid(text) || assets.length);
        messages.push(assistant);
        return {
          ...this.summary,
          kind: reply.finish === "stop" ? "done" : "limited",
          text,
          assets,
          history: r.ephemeral ? [] : messages,
        };
      }
    } finally {
      this.release();
    }
  }
}
function supports(
  f: Features,
  route: Route,
  messages: Message[],
  tools: Descriptor[],
  choice: Choice,
  retention: string[],
  stream: boolean,
) {
  return (
    (!tools.length || f.tools) &&
    (!stream || f.stream) &&
    f.choice.includes(typeof choice === "string" ? choice : "named") &&
    retention.every((x) => f.retention.includes(x)) &&
    Object.keys(route.options ?? {}).every((k) => f.options.includes(k)) &&
    messages.every((m) =>
      m.role === "tool"
        ? f.tools
        : m.content.every((b) => f.inputs.includes(b.kind)) &&
          (m.role !== "assistant" ||
            !m.calls.length ||
            (f.tools && (m.calls.length === 1 || f.multiple))),
    )
  );
}
