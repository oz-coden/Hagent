import { scopes, type Scope, type Rule, type Access } from "./index.js";
export type Resource = "history" | "memory" | "instructions" | "preset";
export type Use = "manual" | "agent" | "automatic";
export interface Source {
  scope: string;
  name: string;
  interfaceId: string;
  /** New opaque generation for every re-link. Never an access token. */
  binding: string;
  resources: Partial<Record<Resource, readonly Use[]>>;
  prelink?: boolean;
  defaults?: Partial<Record<Resource, readonly Use[]>>;
}
export interface ShareContext {
  nodes: readonly Scope[];
  rules?: readonly Rule[];
  sources: readonly Source[];
  authorize(request: Access & { use: Use; prelink: boolean }): boolean;
}
export interface Preference {
  uses: Use[];
  prelink: boolean;
}
export interface ShareStore {
  get(key: string): Preference | undefined;
  set(key: string, value: Preference): unknown;
}
const uses: Use[] = ["manual", "agent", "automatic"];
/** The caller supplies current identity, memberships, destination audience and rules. */
export function sharing(store: ShareStore = new Map<string, Preference>()) {
  return (owner: string, from: string, context: ShareContext) => {
    const graph = scopes(context.nodes, context.rules);
    graph.ancestors(from);
    const sources = context.sources;
    if (
      !owner.trim() ||
      new Set(sources.map((s) => s.scope)).size !== sources.length
    )
      throw Error("Invalid sharing context");
    function state(source: Source, resource: Resource) {
      const supported = source.resources[resource];
      if (!supported || !source.binding.trim())
        throw Error("Unknown sharing resource");
      const key = JSON.stringify([
        owner,
        from,
        source.scope,
        source.binding,
        resource,
      ]);
      const permit = (use: Use, prelink = false) =>
        supported.includes(use) &&
        graph.allows(
          { from, to: source.scope, resource, operation: "read" },
          (q) => context.authorize({ ...q, use, prelink }),
        );
      const allowed = uses.filter((u) => permit(u));
      const value = store.get(key) ?? {
        uses: source.defaults?.[resource] ?? [],
        prelink: false,
      };
      const effective = allowed.filter((u) => value.uses.includes(u));
      const prelink =
        resource === "memory" &&
        source.prelink === true &&
        allowed.some((u) => permit(u, true));
      return { key, allowed, effective, prelink, permit, value };
    }
    function list() {
      return sources.flatMap((s) =>
        Object.keys(s.resources).map((k) => {
          const resource = k as Resource;
          const { allowed, effective, prelink, value } = state(s, resource);
          return {
            scope: s.scope,
            name: s.name,
            interfaceId: s.interfaceId,
            resource,
            allowed,
            effective,
            prelink,
            includeEarlier: prelink && value.prelink,
            binding: s.binding,
          };
        }),
      );
    }
    function change(
      scope: string,
      binding: string,
      resource: Resource,
      value: Preference,
    ) {
      const source = sources.find(
        (s) => s.scope === scope && s.binding === binding,
      );
      if (!source || !Object.hasOwn(source.resources, resource))
        throw Error("Unknown source");
      const { key, allowed, prelink } = state(source, resource);
      if (
        !Array.isArray(value.uses) ||
        value.uses.some((u) => !allowed.includes(u)) ||
        typeof value.prelink !== "boolean" ||
        (value.prelink && !prelink)
      )
        throw Error("Unavailable permission");
      store.set(key, {
        uses: [...new Set(value.uses)],
        prelink: value.prelink,
      });
    }
    function allows(
      scope: string,
      resource: Resource,
      use: Use,
      earlier = false,
    ) {
      const s = sources.find((x) => x.scope === scope);
      if (!s || !Object.hasOwn(s.resources, resource)) return false;
      const st = state(s, resource);
      return (
        st.effective.includes(use) &&
        (!earlier || (st.prelink && st.value.prelink && st.permit(use, true)))
      );
    }
    return { list, change, allows };
  };
}
