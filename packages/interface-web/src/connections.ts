interface View {
  list(): { id: string; enabled: boolean; title?: string; text: string }[];
  add(text: string, fields: { title?: string }): unknown;
  update(
    id: string,
    patch: { text?: string; title?: string; enabled?: boolean },
  ): unknown;
  delete(id: string): unknown;
}
export interface DiscordAccess {
  links?: {
    issue(userId: string, discordId: string): string;
    unlink(userId: string, discordId: string): void;
  };
  targets?(userId: string): Promise<{ id: string; name: string }[]>;
  /** Check target membership and Discord permissions again for every operation. */
  open?(
    userId: string,
    target: string,
    operation: string,
  ): Promise<View | undefined>;
}
function required(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw Error();
  return value;
}
export async function connections(
  access: DiscordAccess,
  user: string,
  body: Record<string, unknown>,
  active: () => boolean,
) {
  const op = required(body.action);
  if (op === "targets") {
    const items = (await access.targets?.(user)) ?? [];
    if (!active()) throw Error();
    return {
      link: !!access.links,
      items: items.map(({ id, name }) => ({ id, name })),
    };
  }
  if (op === "issue" || op === "unlink") {
    const discordId = required(body.discordId);
    if (!access.links || !/^\d{1,20}$/.test(discordId)) throw Error();
    if (op === "issue") return { code: access.links.issue(user, discordId) };
    access.links.unlink(user, discordId);
    return {};
  }
  if (!["list", "add", "edit", "enable", "disable", "delete"].includes(op))
    throw Error();
  const view = await access.open?.(user, required(body.target), op);
  if (!view || !active()) throw Error();
  if (op === "list")
    return {
      items: view
        .list()
        .map(({ id, title, text, enabled }) => ({ id, title, text, enabled })),
    };
  if (op === "add" || op === "edit") {
    const text = required(body.text),
      fields = body.title ? { title: required(body.title) } : {};
    if (op === "add") view.add(text, fields);
    else view.update(required(body.id), { ...fields, text });
  } else if (op === "delete") view.delete(required(body.id));
  else view.update(required(body.id), { enabled: op === "enable" });
  return {};
}
