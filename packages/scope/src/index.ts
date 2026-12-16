export type Operation = "read" | "create" | "update" | "delete";
export interface Boundary {
  readOutside?: boolean;
  allowOutsideRead?: boolean;
}
export interface Scope {
  id: string;
  parentId?: string | null;
  policy?: Record<string, Boundary>;
}
export interface Access {
  from: string;
  to: string;
  resource: string;
  operation: Operation;
}
export interface Rule extends Omit<Access, "operation"> {
  permissions: Partial<Record<Operation, boolean>>;
}
/** from is the requesting context; to is the data's home. */
export function scopes(nodes: readonly Scope[], rules: readonly Rule[] = []) {
  const map = new Map<string, Scope>();
  for (const node of nodes) {
    if (!node.id?.trim() || map.has(node.id)) throw Error("Invalid scope ID");
    map.set(node.id, structuredClone(node));
  }
  function path(id: string) {
    const chain: Scope[] = [],
      seen = new Set<string>();
    let key: string | null | undefined = id;
    while (key != null) {
      const node = map.get(key);
      if (!node || seen.has(key)) throw Error("Missing parent or cyclic scope");
      seen.add(key);
      chain.push(node);
      key = node.parentId;
    }
    return chain.reverse();
  }
  for (const id of map.keys()) path(id);
  const edges = new Map<string, Rule["permissions"]>();
  const edge = (r: Omit<Access, "operation">) =>
    JSON.stringify([r.from, r.to, r.resource]);
  for (const r of rules) {
    if (!map.has(r.from) || !map.has(r.to) || !r.resource || edges.has(edge(r)))
      throw Error("Invalid scope rule");
    edges.set(edge(r), structuredClone(r.permissions));
  }
  function allows(q: Access, authorize: (request: Access) => boolean) {
    const { from, to, resource, operation } = q;
    if (
      !map.has(from) ||
      !map.has(to) ||
      !resource ||
      !["read", "create", "update", "delete"].includes(operation)
    )
      return false;
    if (authorize({ ...q }) !== true) return false;
    const rule = edges.get(edge(q));
    const explicit =
      rule && Object.hasOwn(rule, operation) ? rule[operation] : undefined;
    if (explicit === false) return false;
    if (from === to) return true;
    const a = path(from),
      b = path(to);
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    if (operation !== "read") return explicit === true;
    if (i === 0 && explicit !== true) return false;
    const blocked = (node: Scope, key: keyof Boundary) =>
      node.policy &&
      Object.hasOwn(node.policy, resource) &&
      node.policy[resource]?.[key] === false;
    return (
      !a.slice(i).some((n) => blocked(n, "readOutside")) &&
      !b.slice(i).some((n) => blocked(n, "allowOutsideRead"))
    );
  }
  return { allows, ancestors: (id: string) => path(id).map((n) => n.id) };
}
export * from "./sharing.js";
