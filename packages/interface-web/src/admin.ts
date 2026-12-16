import type { WebAuth } from "./tasks.js";

interface Role {
  id: string;
  name: string;
  priority: number;
  permissions: Record<string, "allow" | "deny">;
  allowances?: Record<string, number | "unlimited">;
}
interface Directory extends Omit<WebAuth, "canUse"> {
  readonly owner: string | null;
  users(): { id: string; name: string; enabled: boolean; roles: string[] }[];
  roles(): Role[];
  allowed(id: string, key: string): boolean;
  memberIds(ids: Iterable<string>): string[];
  create(actor: string, name: string, password: string): Promise<unknown>;
  resetPassword(actor: string, id: string, password: string): Promise<void>;
  assign(actor: string, id: string, roles: string[]): void;
  setEnabled(actor: string, id: string, enabled: boolean): void;
  deleteUser(actor: string, id: string): void;
  setRole(actor: string, id: string, role: Role | null): void;
  transfer(actor: string, id: string, password: string): Promise<void>;
  enable(password: string): Promise<void>;
}
interface Usage {
  calls: number;
  knownTokens: number;
  unknownTokens: number;
  knownCost: number;
  unknownCost: number;
}
export interface AdminOptions {
  reports?: import("./tasks.js").WebUsage;
  canUse(id: string): boolean;
  permissions?: readonly string[];
  allowances?: readonly string[];
  ledger?: { totals(): Usage; totalsForUsers(ids: string[]): Usage };
  costUnit?: string;
  metrics?: {
    totals(kind: string): { count: number };
    totalsForUsers(kind: string, ids: string[]): { count: number };
  };
  /** Clean up host-owned data after account removal. Omit to hide deletion. */
  purge?(id: string): Promise<void>;
}
export interface AdminApi {
  visible(id: string): boolean;
  handle(
    actor: string,
    input: Record<string, unknown>,
    forget: (id: string) => Promise<void>,
  ): Promise<unknown>;
}
const grants = {
  create: "identity.users.create",
  reset: "identity.users.reset",
  enabled: "identity.users.manage",
  remove: "identity.users.delete",
  role: "identity.roles.manage",
  assign: "identity.roles.manage",
  usage: "web.usage.read",
};
function inputText(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 4096)
    throw Error("Invalid field");
  return value;
}
function choice(value: unknown, keys: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !keys.includes(k))
  )
    throw Error("Invalid keys");
  return value;
}
function summary({
  calls,
  knownTokens,
  unknownTokens,
  knownCost,
  unknownCost,
}: Usage) {
  return { calls, knownTokens, unknownTokens, knownCost, unknownCost };
}
/** Opt in to HTTP management with the same identity used for login. */
export function webAdmin(directory: Directory, options: AdminOptions): WebAuth {
  const permissionKeys = [
    ...new Set([
      "web.use",
      "web.admin",
      ...Object.values(grants),
      ...(options.permissions ?? []),
      "identity.administrator",
    ]),
  ];
  const allowanceKeys = [
    ...new Set(["calls", "tokens", "cost", ...(options.allowances ?? [])]),
  ];
  function visible(id: string) {
    return directory.owner === null || directory.allowed(id, "web.admin");
  }
  let writing = false;
  const admin: AdminApi = {
    visible,
    async handle(actor, body, forget) {
      if (!visible(actor)) throw Error("Denied");
      const owner = directory.owner;
      const actions =
        owner === null
          ? ["enable"]
          : Object.entries(grants)
              .filter(
                ([key, permission]) =>
                  (key !== "remove" || options.purge) &&
                  (key !== "usage" ||
                    (options.reports
                      ? options.reports.disclosure(actor, "admin")
                      : options.ledger)) &&
                  directory.allowed(actor, permission),
              )
              .map(([key]) => key);
      if (owner === actor) actions.push("transfer");
      const action = inputText(body.action);
      if (action === "view") {
        const edit = actions.includes("role") || !owner;
        const users = directory.users();
        const roles = directory.roles().sort((a, b) => b.priority - a.priority);
        const rank = (id: string) =>
          id === owner
            ? Infinity
            : (roles.find((r) =>
                users.find((u) => u.id === id)?.roles.includes(r.id),
              )?.priority ?? 0);
        const top = rank(actor);
        return {
          owner,
          actor,
          actions,
          permissionKeys,
          allowanceKeys,
          users: users.map(({ id, name, roles, enabled }) => ({
            id,
            name,
            roles,
            enabled,
            lower: rank(id) < top,
          })),
          roles: roles.map(
            ({ id, name, priority, permissions, allowances }) => ({
              id,
              name,
              priority,
              lower: priority < top,
              ...(edit && { permissions, allowances }),
            }),
          ),
          ...(options.reports
            ? { reports: true }
            : { unit: options.costUnit ?? "原価単位" }),
        };
      }
      if (!actions.includes(action)) throw Error("Denied");
      if (action === "usage") {
        const ledger = options.ledger!;
        const ids = body.roles;
        if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
          throw Error("Invalid selection");
        const selected = ids.length
          ? directory.memberIds(ids)
          : directory.users().map((u) => u.id);
        if (options.reports) {
          const policy = options.reports.disclosure(actor, "admin");
          if (!policy) throw Error("Denied");
          const query = body.query as import("@hagent/accounting").ReportQuery;
          const report = options.reports.report;
          return {
            report: report(ids.length ? selected : undefined, policy, query),
            rows: selected.map((id) => ({
              id,
              values: report([id], policy, query).total,
            })),
          };
        }
        const report = (users?: string[]) => ({
          ...summary(users ? ledger.totalsForUsers(users) : ledger.totals()),
          ...(options.metrics && {
            tools: (users
              ? options.metrics.totalsForUsers("tool", users)
              : options.metrics.totals("tool")
            ).count,
          }),
        });
        return {
          total: report(ids.length ? selected : undefined),
          rows: selected.map((id) => ({ id, ...report([id]) })),
        };
      }
      if (writing) throw Error("Busy");
      writing = true;
      try {
        if (action === "enable")
          await directory.enable(inputText(body.password));
        else if (action === "create")
          await directory.create(
            actor,
            inputText(body.name),
            inputText(body.password),
          );
        else {
          const id = inputText(body.id);
          switch (action) {
            case "enabled":
              if (typeof body.enabled !== "boolean") throw Error();
              directory.setEnabled(actor, id, body.enabled);
              break;
            case "assign":
              if (
                !Array.isArray(body.roles) ||
                !body.roles.every((k) => typeof k === "string")
              )
                throw Error();
              directory.assign(actor, id, body.roles);
              break;
            case "role": {
              const existing = directory.roles().find((role) => role.id === id);
              if (existing) {
                choice(existing.permissions, permissionKeys);
                choice(existing.allowances ?? {}, allowanceKeys);
              }
              if (body.remove === true) {
                directory.setRole(actor, id, null);
                break;
              }
              if (typeof body.priority !== "number") throw Error();
              const permissions = choice(
                body.permissions,
                permissionKeys,
              ) as Role["permissions"];
              const allowances = choice(
                body.allowances ?? {},
                allowanceKeys,
              ) as NonNullable<Role["allowances"]>;
              directory.setRole(actor, id, {
                id,
                name: inputText(body.name),
                priority: body.priority,
                permissions,
                ...(Object.keys(allowances).length ? { allowances } : {}),
              });
              break;
            }
            case "reset":
              await directory.resetPassword(
                actor,
                id,
                inputText(body.password),
              );
              break;
            case "transfer":
              await directory.transfer(actor, id, inputText(body.password));
              break;
            case "remove": {
              const target = directory.users().find((u) => u.id === id);
              if (!target || target.enabled || body.confirm !== target.name)
                throw Error();
              directory.deleteUser(actor, id);
              try {
                await forget(id);
                await options.purge!(id);
              } catch {
                return { cleanupFailed: true, id };
              }
              break;
            }
            default:
              throw Error();
          }
        }
        return { ok: true };
      } finally {
        writing = false;
      }
    },
  };
  return {
    login: (...args) => directory.login(...args),
    session: (t) => directory.session(t),
    logout: (t) => directory.logout(t),
    canUse: options.canUse,
    ...(directory.exchange && {
      exchange: (t: string) => directory.exchange!(t),
    }),
    ...(directory.onDisabled && {
      onDisabled: (cb: (id: string) => void) => directory.onDisabled!(cb),
    }),
    admin,
  };
}
