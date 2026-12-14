import { Ajv, type ValidateFunction } from "ajv";
import { check, valid, freeze, nat, obj, fields } from "./guard.js";
import type {
  Definition,
  Tool,
  Resources,
  ToolIssue,
  Obj,
  Route,
  Limits,
} from "./types.js";

const defaults: Limits = {
  queueMs: 60000,
  runMs: 180000,
  requestMs: 60000,
  toolMs: 15000,
  approvalMs: 90000,
  attempts: 24,
  rounds: 10,
  calls: 30,
  batch: 8,
  parallel: 8,
  resultUnits: 150000,
  itemUnits: 18000,
  maxOutput: 8192,
};
export function route(r: Route) {
  const p = r.provider;
  check(
    valid(r.model) &&
      valid(p.id) &&
      typeof p.features === "function" &&
      typeof p.request === "function",
  );
  if (r.options !== undefined) obj(r.options);
  const provider = Object.freeze({
    id: p.id,
    features: p.features.bind(p),
    request: p.request.bind(p),
    ...(p.dispose && { dispose: p.dispose.bind(p) }),
  });
  return Object.freeze({
    provider,
    model: r.model,
    ...(r.options && { options: freeze(structuredClone(r.options)) }),
  });
}
export const routeId = (r: Route) => JSON.stringify([r.provider.id, r.model]);
export function configure(d: Definition) {
  fields(
    d,
    "model provider instructions options tools authorize approve policyRevision fallback retention prepare retries limits",
  );
  for (const f of [d.authorize, d.approve, d.policyRevision, d.prepare])
    check(f === undefined || typeof f === "function");
  check(d.instructions === undefined || typeof d.instructions === "string");
  check(d.retries === undefined || nat(d.retries));
  check(d.tools === undefined || Array.isArray(d.tools));
  check(
    d.retention === undefined ||
      (Array.isArray(d.retention) && d.retention.every(valid)),
  );
  check(d.fallback === undefined || Array.isArray(d.fallback));
  check(
    d.limits === undefined ||
      (!!d.limits && typeof d.limits === "object" && !Array.isArray(d.limits)),
  );
  const limits = { ...defaults, ...d.limits };
  fields(limits, Object.keys(defaults).join(" "));
  for (const [k, v] of Object.entries(limits))
    check(
      (k === "queueMs" && v === null) ||
        (nat(v) &&
          (!["attempts", "parallel", "maxOutput"].includes(k) || v > 0)),
    );
  const routes = [
    route(d),
    ...(d.fallback ?? []).map((r) => {
      fields(r, "provider options model");
      return route(r);
    }),
  ];
  check(new Set(routes.map(routeId)).size === routes.length);
  return {
    ...d,
    routes,
    limits,
    retention: [...(d.retention ?? [])],
    retries: d.retries ?? 0,
    instructions: d.instructions ?? "",
  };
}
export type Config = ReturnType<typeof configure>;
export type Entry = {
  tool: Tool;
  input: ValidateFunction;
  output: ValidateFunction;
};
function schema(ajv: Ajv, s: Obj) {
  obj(s);
  check(s.type === "object" && s.additionalProperties === false);
  function visit(value: unknown) {
    if (!value || typeof value !== "object") return;
    check(!Object.hasOwn(value, "$ref") && !Object.hasOwn(value, "$async"));
    for (const v of Object.values(value)) visit(v);
  }
  visit(s);
  return ajv.compile(s);
}
export function register(d: Config, r: Resources) {
  const entries = new Map<string, Entry>(),
    issues: ToolIssue[] = [];
  const ajv = new Ajv({
    strict: true,
    ownProperties: true,
    addUsedSchema: false,
    logger: false,
  });
  const seen = new Set<string>(),
    dupes = new Set<string>();
  const candidates = Array.from(d.tools ?? [], (t) => {
    try {
      const name = t?.name;
      if (
        typeof name !== "string" ||
        !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name)
      )
        return;
      if (seen.has(name)) dupes.add(name);
      seen.add(name);
      return { name, t };
    } catch {
      return;
    }
  });
  for (const [index, candidate] of candidates.entries()) {
    if (!candidate) {
      issues.push({ index, code: "invalid" });
      continue;
    }
    const { name, t } = candidate;
    const issue = (code: ToolIssue["code"]) =>
      issues.push({ index, name, code });
    try {
      check(
        valid(t.version) &&
          valid(t.description) &&
          (t.timeoutMs === undefined || nat(t.timeoutMs)),
      );
      if (dupes.has(name)) {
        issue("duplicate");
        continue;
      }
      const tool = Object.freeze({
        ...t,
        name,
        input: freeze(structuredClone(t.input)),
        output: freeze(structuredClone(t.output)),
      });
      const input = schema(ajv, tool.input),
        output = schema(ajv, tool.output);
      if (tool.effect === "pure" || tool.effect === "read") {
        check(
          typeof tool.invoke === "function" &&
            !("perform" in tool) &&
            !("plan" in tool),
        );
        if (tool.effect === "read" && !d.authorize) {
          issue("missing_dependency");
          continue;
        }
      } else {
        check(
          ["external", "write", "execute"].includes(tool.effect) &&
            !("invoke" in tool) &&
            typeof tool.plan === "function" &&
            typeof tool.perform === "function",
        );
        check(
          tool.operationKey === undefined ||
            (tool.effect === "write" && tool.operationKey === "call"),
        );
        check(["interactive", "policy"].includes(tool.approval));
        if (tool.effect === "external" || tool.service !== undefined)
          check(valid(tool.service));
        if (tool.minimumUnits !== undefined)
          check(tool.service && nat(tool.minimumUnits));
        const j = r.journal;
        if (
          !d.authorize ||
          j?.durable !== true ||
          [j.claim, j.start, j.finish, j.closeFamily].some(
            (f) => typeof f !== "function",
          ) ||
          (tool.approval === "interactive" &&
            (!d.approve || !d.policyRevision)) ||
          (tool.service &&
            (typeof r.external?.take !== "function" ||
              typeof r.external.finish !== "function"))
        ) {
          issue("missing_dependency");
          continue;
        }
      }
      entries.set(name, { tool, input, output });
    } catch {
      issue("invalid");
    }
  }
  return { entries, issues: freeze(issues) };
}
