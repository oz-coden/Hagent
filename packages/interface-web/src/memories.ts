import { memory, type MemoryStore, type MemoryPolicy } from "@hagent/memory";

export interface MemoryAccess {
  store: MemoryStore;
  /** Stable owner for a local launch link. Ignored on authenticated hosts. */
  localOwnerId?: string;
  /** Map server-owned conversation metadata to a host scope. */
  sourceScope?(
    userId: string,
    source: { id: string; group: string | null },
  ): string;
  targets(userId: string): readonly { id: string; name: string }[];
  authorize(
    userId: string,
    request: Parameters<NonNullable<MemoryPolicy["access"]>>[0],
  ): boolean;
}

function required(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw Error("Invalid field");
  return value;
}

export function memories(
  config: MemoryAccess,
  ownerId: string,
  body: Record<string, unknown>,
  source?: { id: string; group: string | null },
) {
  const targets = config
    .targets(ownerId)
    .map(({ id, name }) => ({ id: required(id), name: required(name) }));
  const ids = new Set(targets.map((t) => t.id));
  if (ids.size !== targets.length) throw Error("Duplicate target");
  if (body.action === "targets") return { targets };
  const scope = required(body.scope);
  if (!ids.has(scope)) throw Error("Unknown target");
  const from = source
    ? required(
        config.sourceScope
          ? config.sourceScope(ownerId, source)
          : (source.group ?? source.id),
      )
    : scope;
  // Cross-scope reads available to an Agent must not expand this management view.
  const view = memory(
    {
      ownerId,
      ...(source && { conversationId: source.id }),
      scope,
      access: (q) =>
        ids.has(q.to) &&
        (q.to === scope || q.operation === "create") &&
        config.authorize(ownerId, { ...q, from }) === true,
    },
    config.store,
  );
  if (body.action === "save" || (body.action === "remember" && source)) {
    view.save(required(body.text));
    return {};
  }
  const entries = view.list();
  if (body.action === "list") {
    const query =
      typeof body.query === "string" ? body.query.toLowerCase() : "";
    return {
      items: entries
        .filter((e) => e.text.toLowerCase().includes(query))
        .map(({ id, text, enabled, updatedAt }) => ({
          id,
          text,
          enabled: enabled !== false,
          updatedAt,
        })),
    };
  }
  const id = required(body.id);
  const current = entries.find((e) => e.id === id);
  if (!current || current.updatedAt !== body.updatedAt)
    throw Error("Unavailable or stale memory");
  switch (body.action) {
    case "edit":
      view.update(id, required(body.text));
      break;
    case "enable":
    case "disable":
      view.setEnabled(id, body.action === "enable");
      break;
    case "move":
      view.move(id, required(body.destination));
      break;
    case "delete":
      view.remove(id);
      break;
    default:
      throw Error("Invalid operation");
  }
  return {};
}
