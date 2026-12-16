import type { Tool } from "@hargeness/core";

export interface MemoryEntry {
  format: 1;
  id: string;
  scope: string;
  text: string;
  createdAt: number;
  updatedAt: number;
}
export interface MemoryStore {
  get(id: string): MemoryEntry | undefined;
  set(id: string, entry: MemoryEntry): unknown;
  values(): Iterable<MemoryEntry>;
  delete(id: string): boolean;
}
export type Operation = keyof MemoryToolMap;

export interface MemoryPolicy {
  /** Bound by the host. Tools cannot select a scope. */
  scope: string;
  allow?(
    operation: Operation,
    entry: Readonly<MemoryEntry>,
    newText?: string,
  ): boolean;
}

function required(value: unknown) {
  if (typeof value !== "string" || !value.trim())
    throw new Error("Expected nonempty text");
  return value;
}

export function memory(
  { scope, allow }: MemoryPolicy,
  store: MemoryStore = new Map<string, MemoryEntry>(),
) {
  required(scope);
  for (const e of store.values()) {
    if (
      e.format !== 1 ||
      typeof e.id !== "string" ||
      typeof e.scope !== "string" ||
      typeof e.text !== "string"
    )
      throw new Error("Unsupported memory record");
  }
  function permitted(
    operation: Operation,
    entry: MemoryEntry,
    newText?: string,
  ) {
    return (
      entry.scope === scope &&
      (!allow || allow(operation, { ...entry }, newText) === true)
    );
  }
  function existing(id: string, operation: Operation, newText?: string) {
    const entry = store.get(required(id));
    if (!entry || entry.id !== id || !permitted(operation, entry, newText))
      throw new Error("Memory unavailable");
    return entry;
  }
  return {
    save(text: string) {
      const now = Date.now();
      const entry: MemoryEntry = {
        format: 1,
        id: crypto.randomUUID(),
        scope,
        text: required(text),
        createdAt: now,
        updatedAt: now,
      };
      if (!permitted("save", entry, text))
        throw new Error("Memory unavailable");
      store.set(entry.id, { ...entry });
      return entry;
    },
    search(query = "") {
      const needle = query.toLowerCase();
      return Array.from(store.values())
        .filter(
          (e) =>
            permitted("search", e) && e.text.toLowerCase().includes(needle),
        )
        .map((e) => ({ ...e }));
    },
    update(id: string, text: string) {
      const entry = {
        ...existing(id, "update", required(text)),
        text,
        updatedAt: Date.now(),
      };
      store.set(id, { ...entry });
      return entry;
    },
    delete(id: string) {
      existing(id, "delete");
      return store.delete(id);
    },
  };
}

interface MemoryToolMap {
  save: Tool<{ text: string }, MemoryEntry>;
  search: Tool<{ query: string }, MemoryEntry[]>;
  update: Tool<{ id: string; text: string }, MemoryEntry>;
  delete: Tool<{ id: string }, boolean>;
}

/** Expose only the operations chosen by this host. */
export function memoryTools<const Ops extends readonly Operation[]>(
  view: ReturnType<typeof memory>,
  operations: Ops,
): { [K in keyof Ops]: MemoryToolMap[Ops[K]] };
export function memoryTools(
  view: ReturnType<typeof memory>,
  operations: readonly Operation[],
): Tool<Record<string, unknown>, unknown>[] {
  const definitions = {
    search: [
      "Search visible memories by substring. An empty query lists all.",
      ["query"],
    ],
    save: ["Save a new memory.", ["text"]],
    update: ["Replace a memory by ID.", ["id", "text"]],
    delete: ["Delete a memory by ID.", ["id"]],
  } as const;
  return operations.map((operation) => {
    const [description, requiredKeys] = definitions[operation];
    return {
      name: "memory_" + operation,
      description,
      parameters: {
        type: "object",
        properties: Object.fromEntries(
          requiredKeys.map((k) => [
            k,
            { type: "string", minLength: k === "query" ? 0 : 1 },
          ]),
        ),
        required: requiredKeys,
        additionalProperties: false,
      },
      execute(args, { signal }) {
        signal.throwIfAborted();
        switch (operation) {
          case "search":
            if (typeof args.query !== "string")
              throw new Error("Missing query");
            return view.search(args.query);
          case "save":
            return view.save(required(args.text));
          case "update":
            return view.update(required(args.id), required(args.text));
          case "delete":
            return view.delete(required(args.id));
        }
      },
    };
  });
}
