import { randomUUID } from "node:crypto";
export type Value = string | boolean | number | string[];
export type Field = { name: string; default?: Value } & (
  | { type: "boolean" }
  | { type: "number"; min: number; max: number }
  | { type: "string"; maxLength: number }
  | { type: "select" | "multiSelect"; choices: readonly string[] }
);
export interface Settings {
  model?: string;
  values?: Record<string, Value>;
  tools?: Record<string, boolean>;
  instructions?: Record<string, boolean>;
  text?: string;
  memory?: boolean;
  extraction?: string | false;
  history?: boolean;
  preset?: string;
}
interface Preset {
  id: string;
  name: string;
  settings: Settings;
}
type Boundaries = Partial<
  Record<
    "memory" | "history",
    { readOutside: boolean; allowOutsideRead: boolean }
  >
>;
export interface Group extends Preset {
  parent: string | null;
  policy?: Boundaries;
}
export interface Catalog {
  /** Only the host can offer extraction models. No default means off. */
  extraction?: { models: readonly string[]; defaultModel?: string };
  models: readonly {
    id: string;
    name: string;
    fields?: Record<string, Field>;
  }[];
  tools: readonly string[];
  presets?: readonly Preset[];
  defaults?: Settings;
}
export interface Workspace {
  pinned?: Pick<Settings, "model" | "values">;
  revision: number;
  groups: Group[];
  presets: Preset[];
  instructions: {
    id: string;
    name: string;
    text: string;
    enabled: boolean;
    order: number;
  }[];
  defaults: Settings;
}
export interface WorkspaceOptions {
  catalog(userId?: string): Catalog;
  store?: {
    get(key: string): Workspace | undefined;
    set(key: string, state: Workspace): unknown;
    delete(key: string): boolean;
  };
}
export interface ChatSettings {
  group: string | null;
  settings: Settings;
}
function check(value: unknown): asserts value {
  if (!value) throw Error("Invalid workspace settings");
}
function object(v: unknown): asserts v is Record<string, unknown> {
  check(v && typeof v === "object" && !Array.isArray(v));
}
function title(v: unknown) {
  check(typeof v === "string" && v.trim() && v.length <= 120);
  return v.trim();
}
function valid(field: Field, v: Value) {
  switch (field.type) {
    case "boolean":
      return typeof v === "boolean";
    case "number":
      return (
        typeof v === "number" &&
        Number.isFinite(v) &&
        v >= field.min &&
        v <= field.max
      );
    case "string":
      return typeof v === "string" && v.length <= field.maxLength;
    case "select":
      return typeof v === "string" && field.choices.includes(v);
    case "multiSelect":
      return Array.isArray(v) && v.every((x) => field.choices.includes(x));
  }
}
function path(state: Workspace, id: string | null) {
  const nodes = new Map(state.groups.map((g) => [g.id, g]));
  const result: Group[] = [];
  while (id !== null) {
    const node = nodes.get(id);
    check(node && result.length < nodes.size);
    result.push(node);
    id = node.parent;
  }
  return result.reverse();
}
function validate(
  settings: Settings,
  catalog: Catalog,
  state: Workspace,
  preset = false,
  stored = false,
) {
  object(settings);
  check(
    Object.keys(settings).every((k) =>
      [
        "model",
        "values",
        "text",
        "tools",
        "instructions",
        "memory",
        "extraction",
        "history",
        "preset",
      ].includes(k),
    ),
  );
  if (settings.extraction !== undefined && settings.extraction !== false)
    check(
      typeof settings.extraction === "string" &&
        (stored || catalog.extraction?.models.includes(settings.extraction)),
    );
  if (settings.preset !== undefined)
    check(
      !preset &&
        [...(catalog.presets ?? []), ...state.presets].some(
          (p) => p.id === settings.preset,
        ),
    );
  if (settings.text !== undefined)
    check(typeof settings.text === "string" && settings.text.length <= 16000);
  for (const key of ["memory", "history"] as const)
    check(settings[key] === undefined || typeof settings[key] === "boolean");
  for (const [map, keys] of [
    [settings.tools, catalog.tools],
    [settings.instructions, state.instructions.map((i) => i.id)],
  ] as const) {
    if (map === undefined) continue;
    object(map);
    for (const [key, v] of Object.entries(map))
      check(keys.includes(key) && typeof v === "boolean");
  }
  if (settings.model !== undefined || settings.values !== undefined) {
    const model = catalog.models.find((m) => m.id === settings.model);
    check(model);
    if (settings.values !== undefined) {
      object(settings.values);
      for (const [key, value] of Object.entries(settings.values))
        check(
          model.fields &&
            Object.hasOwn(model.fields, key) &&
            valid(model.fields[key]!, value as Value),
        );
    }
  }
}
export function workspace(options: WorkspaceOptions) {
  const listeners = new Set<(user?: string) => void>();
  const stores = new Set<(user?: string) => ChatSettings[]>();
  const store = options.store ?? new Map<string, Workspace>();
  const key = (user?: string) => JSON.stringify(["workspace", user ?? null]);
  function read(user?: string) {
    const state = structuredClone(
      store.get(key(user)) ?? {
        revision: 0,
        groups: [],
        presets: [],
        instructions: [],
        defaults: {},
      },
    );
    const catalog = structuredClone(options.catalog(user));
    check(
      catalog.models.length &&
        new Set(catalog.models.map((m) => m.id)).size === catalog.models.length,
    );
    const policy = catalog.extraction;
    if (policy)
      check(
        Array.isArray(policy.models) &&
          policy.models.every((id) => typeof id === "string" && id.trim()) &&
          new Set(policy.models).size === policy.models.length &&
          (policy.defaultModel === undefined ||
            policy.models.includes(policy.defaultModel)),
      );
    return { state, catalog };
  }
  function resolve(
    user: string | undefined,
    chat: ChatSettings,
    once: Settings = {},
    temporary = false,
  ) {
    const { state, catalog } = read(user);
    const groups = path(state, chat.group);
    const layers: Settings[] = [
      catalog.defaults ?? {},
      state.defaults,
      ...groups.map((g) => g.settings),
      chat.settings,
      state.pinned ?? {},
      once,
    ];
    const presets: string[] = [],
      texts: string[] = [];
    const tools = new Map<string, boolean>(),
      overrides = new Map<string, boolean>();
    let model = catalog.models[0]!,
      values = new Map<string, Value>(),
      extraction: string | false | undefined = catalog.extraction
        ? (catalog.extraction.defaultModel ?? false)
        : undefined,
      memory = true,
      history = true;
    function apply(s: Settings) {
      if (s.model !== undefined) {
        if (s.model !== model.id) values.clear();
        model = catalog.models.find((m) => m.id === s.model)!;
      }
      for (const [k, v] of Object.entries(s.values ?? {})) values.set(k, v);
      for (const [k, v] of Object.entries(s.tools ?? {})) tools.set(k, v);
      for (const [k, v] of Object.entries(s.instructions ?? {}))
        overrides.set(k, v);
      extraction = s.extraction ?? extraction;
      memory = s.memory ?? memory;
      history = s.history ?? history;
    }
    for (const layer of layers) {
      validate(layer, catalog, state, false, layer !== once);
      if (layer.preset) {
        const p = [...(catalog.presets ?? []), ...state.presets].find(
          (p) => p.id === layer.preset,
        )!;
        validate(p.settings, catalog, state, true, true);
        apply(p.settings);
        if (p.settings.text) presets.push(p.settings.text);
      }
      apply(layer);
      if (layer.text) texts.push(layer.text);
    }
    for (const [k, f] of Object.entries(model.fields ?? {}))
      if (!values.has(k) && f.default !== undefined) {
        check(valid(f, f.default));
        values.set(k, f.default);
      }
    const personal = state.instructions
      .filter((i) => overrides.get(i.id) ?? i.enabled)
      .sort((a, b) => a.order - b.order)
      .map((i) => i.text);
    return {
      model: model.id,
      values: Object.fromEntries(values),
      groups: groups.map((g) => g.id),
      scopes: state.groups.map((g) => ({
        id: g.id,
        parentId: g.parent,
        policy: g.policy ?? {},
      })),
      memory: !temporary && memory,
      extraction:
        temporary ||
        !memory ||
        state.defaults.extraction === false ||
        (typeof extraction === "string" &&
          !catalog.extraction?.models.includes(extraction))
          ? (false as const)
          : extraction,
      history: !temporary && history,
      tools: catalog.tools.filter(
        (k) =>
          tools.get(k) !== false &&
          (!k.startsWith("memory_") || (!temporary && memory)) &&
          (k !== "history_search" || (!temporary && history)),
      ),
      text: [...personal, ...presets, ...texts].join("\n\n"),
    };
  }
  function edit(
    user: string | undefined,
    input: Record<string, unknown>,
    chats: ChatSettings[],
  ) {
    const { state, catalog } = read(user);
    check(input.revision === state.revision);
    const { kind, id, remove } = input;
    const layers = () => [
      state.defaults,
      ...state.groups.map((g) => g.settings),
      ...state.presets.map((p) => p.settings),
      ...chats.map((c) => c.settings),
    ];
    if (kind === "instruction") {
      const old = state.instructions.find((i) => i.id === id);
      check(old || id === undefined);
      if (old) state.instructions.splice(state.instructions.indexOf(old), 1);
      if (remove) {
        check(
          old &&
            !layers().some((s) => Object.hasOwn(s.instructions ?? {}, old.id)),
        );
      } else {
        const { text, enabled, order } = input;
        check(
          typeof text === "string" &&
            text.trim() &&
            text.length <= 16000 &&
            typeof enabled === "boolean" &&
            typeof order === "number" &&
            Number.isSafeInteger(order),
        );
        state.instructions.push({
          id: old?.id ?? randomUUID(),
          name: title(input.name),
          text,
          enabled,
          order,
        });
      }
    } else {
      const settings = (input.settings ?? {}) as Settings;
      validate(settings, catalog, state, kind === "preset");
      if (kind === "pin") {
        if (remove === true) delete state.pinned;
        else {
          check(
            settings.model &&
              Object.keys(settings).every(
                (k) => k === "model" || k === "values",
              ),
          );
          state.pinned = settings;
        }
      } else if (kind === "defaults") state.defaults = settings;
      else if (kind === "group") {
        const old = state.groups.find((g) => g.id === id);
        check(old || id === undefined);
        if (old) state.groups.splice(state.groups.indexOf(old), 1);
        if (remove)
          check(
            old &&
              !state.groups.some((g) => g.parent === id) &&
              !chats.some((c) => c.group === id),
          );
        else {
          const parent = input.parent as string | null;
          check(!old || parent === old.parent || input.confirm === true);
          path(state, parent);
          const policy: Boundaries = {};
          if (input.policy !== undefined) {
            object(input.policy);
            for (const resource of ["memory", "history"] as const) {
              const boundary = input.policy[resource];
              if (boundary === undefined) continue;
              object(boundary);
              const { readOutside, allowOutsideRead } = boundary;
              check(
                typeof readOutside === "boolean" &&
                  typeof allowOutsideRead === "boolean",
              );
              policy[resource] = { readOutside, allowOutsideRead };
            }
          }
          state.groups.push({
            id: old?.id ?? randomUUID(),
            name: title(input.name),
            settings,
            parent,
            policy,
          });
        }
      } else {
        check(kind === "preset");
        const old = state.presets.find((p) => p.id === id);
        check(old || id === undefined);
        if (old) state.presets.splice(state.presets.indexOf(old), 1);
        if (remove) check(old && !layers().some((s) => s.preset === id));
        else
          state.presets.push({
            id: old?.id ?? randomUUID(),
            name: title(input.name),
            settings,
          });
      }
    }
    state.revision++;
    store.set(key(user), structuredClone(state));
    for (const listener of [...listeners]) {
      try {
        void Promise.resolve(listener(user)).catch(() => {});
      } catch {
        // A committed revision must reach the other hosts.
      }
    }
  }
  return {
    read,
    attach(
      chats: (user?: string) => ChatSettings[],
      changed: (user?: string) => void,
    ) {
      stores.add(chats);
      listeners.add(changed);
      return () => {
        stores.delete(chats);
        listeners.delete(changed);
      };
    },
    personal(user: string) {
      check(user.trim());
      function list() {
        return read(user)
          .state.instructions.map(({ name, ...item }) => ({
            ...item,
            scope: user,
            title: name,
          }))
          .sort((a, b) => a.order - b.order);
      }
      function change(
        id: string | undefined,
        patch: Partial<{
          title: string;
          text: string;
          enabled: boolean;
          order: number;
        }>,
        remove = false,
      ) {
        const { state } = read(user);
        const old = state.instructions.find((i) => i.id === id);
        check(old || id === undefined);
        edit(
          user,
          {
            kind: "instruction",
            id,
            remove,
            revision: state.revision,
            name: patch.title ?? old?.name ?? "指示",
            text: patch.text ?? old?.text,
            enabled: patch.enabled ?? old?.enabled ?? true,
            order:
              patch.order ??
              old?.order ??
              Math.max(-1, ...state.instructions.map((i) => i.order)) + 1,
          },
          Array.from(stores).flatMap((fn) => fn(user)),
        );
        return state.revision;
      }
      return {
        list,
        add(text: string, opts: { title?: string } = {}) {
          change(undefined, { text, ...opts });
        },
        update(
          id: string,
          patch: Partial<{ title: string; text: string; enabled: boolean }>,
        ) {
          check(id);
          change(id, patch);
        },
        delete(id: string) {
          check(id);
          change(id, {}, true);
        },
      };
    },
    resolve,
    edit,
    purge: (user: string) => store.delete(key(user)),
  };
}
export type ResolvedSettings = ReturnType<
  ReturnType<typeof workspace>["resolve"]
>;

export type SharedWorkspace = ReturnType<typeof workspace>;
export interface Profile {
  workspace: SharedWorkspace;
  userId: string;
  authorize: (id: string) => boolean;
  chat?: ChatSettings;
  once?: Settings;
  /** Additional instructions for this interface only. */
  extra?: string;
}
export function resolveProfile(profile: Profile, temporary: boolean) {
  const { userId, workspace, authorize, chat, once, extra } = profile;
  check(userId.trim() && authorize(userId) === true);
  const settings = workspace.resolve(
    userId,
    chat ?? { group: null, settings: {} },
    once,
    temporary,
  );
  if (extra)
    settings.text = [settings.text, extra].filter(Boolean).join("\n\n");
  return settings;
}
