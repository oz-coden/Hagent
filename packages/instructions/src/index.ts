import { randomUUID } from "node:crypto";
export interface Instruction {
  id: string;
  scope: string;
  text: string;
  title?: string;
  enabled: boolean;
  order: number;
}
export interface Store {
  get(id: string): Instruction | undefined;
  values(): Iterable<Instruction>;
  set(id: string, value: Instruction): void;
  delete(id: string): boolean;
}
type Fields = Pick<Instruction, "text" | "title" | "enabled" | "order">;
export function instructions(
  scope: string,
  store: Store = new Map<string, Instruction>(),
  authorize: (
    action: "read" | "write" | "delete",
    scope: string,
  ) => boolean = () => true,
) {
  if (!scope.trim()) throw Error("Missing scope");
  function requireAccess(action: "read" | "write" | "delete") {
    if (authorize(action, scope) !== true) throw Error("Access denied");
  }
  function list() {
    requireAccess("read");
    return Array.from(store.values())
      .filter((x) => x.scope === scope)
      .map((x) => structuredClone(x))
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  }
  function get(id: string) {
    requireAccess("read");
    const item = store.get(id);
    if (!item || item.scope !== scope) throw Error("Unknown instruction");
    return item;
  }
  function save(item: Instruction) {
    requireAccess("write");
    if (
      !item.text.trim() ||
      !Number.isSafeInteger(item.order) ||
      typeof item.enabled !== "boolean" ||
      (item.title !== undefined && typeof item.title !== "string")
    )
      throw Error("Invalid instruction");
    store.set(item.id, structuredClone(item));
    return item;
  }
  function add(text: string, options: Partial<Omit<Fields, "text">> = {}) {
    return save({
      ...options,
      text,
      id: randomUUID(),
      scope,
      enabled: options.enabled ?? true,
      order: options.order ?? (list().at(-1)?.order ?? -1) + 1,
    });
  }
  return {
    list,
    add,
    update(id: string, patch: Partial<Fields>) {
      return save({ ...get(id), ...patch, id, scope });
    },
    duplicate(id: string) {
      const { text, title, enabled } = get(id);
      return add(text, { ...(title !== undefined ? { title } : {}), enabled });
    },
    delete(id: string) {
      get(id);
      requireAccess("delete");
      return store.delete(id);
    },
  };
}
export interface Layers {
  host?: readonly Instruction[];
  personal?: readonly Instruction[];
  overrides?: Readonly<Record<string, boolean>>;
  preset?: readonly Instruction[];
  groups?: readonly (readonly Instruction[])[];
  chat?: readonly Instruction[];
}
/** Pass groups from root to leaf. Overrides only apply to personal items. */
export function compose(layers: Layers) {
  const {
    host = [],
    personal = [],
    overrides = {},
    preset = [],
    groups = [],
    chat = [],
  } = layers;
  return [
    host,
    personal.filter((x) =>
      Object.hasOwn(overrides, x.id) ? overrides[x.id] === true : x.enabled,
    ),
    preset,
    ...groups,
    chat,
  ]
    .flatMap((items, i) =>
      [...items]
        .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
        .filter((x) => i === 1 || x.enabled)
        .map((x) => x.text),
    )
    .join("\n\n");
}
export * from "./workspace.js";
