import {
  argon2,
  randomBytes,
  randomUUID,
  createHmac,
  createHash,
  timingSafeEqual,
} from "node:crypto";
export const everyone = "@everyone",
  administrator = "identity.administrator";
export interface Role {
  id: string;
  name: string;
  priority: number;
  permissions: Record<string, "allow" | "deny">;
  allowances?: Record<string, number | "unlimited">;
}
export interface User {
  id: string;
  name: string;
  enabled: boolean;
  roles: string[];
}
interface Credential {
  salt: string;
  hash: string;
  algorithm: "argon2id";
  memory: number;
  passes: number;
  parallelism: number;
}
interface Account extends User {
  credential?: Credential;
  links: { provider: string; externalId: string }[];
}
export interface State {
  format: 1;
  owner: string | null;
  users: Account[];
  roles: Role[];
}
export interface IdentityOptions {
  pepper: Uint8Array;
  store?: {
    get(key: string): State | undefined;
    set(key: string, value: State): void;
  };
  now?: () => number;
  sessionMs?: number;
  /** Host verifies an optional second factor before issuing password sessions. */
  secondFactor?: (user: User, proof: unknown) => boolean | Promise<boolean>;
}
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid identity operation or insufficient permission");
}
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const field = <T>(o: Record<string, T> | undefined, k: string) =>
  o && Object.hasOwn(o, k) ? o[k] : undefined;
const admin = (r: Role) => field(r.permissions, administrator) === "allow";
function view({ id, name, enabled, roles }: User): User {
  return { id, name, enabled, roles: [...roles] };
}
export function identity(options: IdentityOptions) {
  const {
    store = new Map<string, State>(),
    now = Date.now,
    sessionMs = 8 * 3600000,
  } = options;
  const pepper = Buffer.from(options.pepper);
  check(
    pepper.length >= 32 && Number.isSafeInteger(sessionMs) && sessionMs > 0,
  );
  const initial = store.get("identity");
  let state: State = structuredClone(
    initial ?? {
      format: 1,
      owner: null,
      users: [
        {
          id: randomUUID(),
          name: "local",
          enabled: true,
          roles: [],
          links: [],
        },
      ],
      roles: [{ id: everyone, name: everyone, priority: 0, permissions: {} }],
    },
  );
  check(
    state.format === 1 &&
      state.users.length &&
      state.roles.some((r) => r.id === everyone),
  );
  if (!initial) store.set("identity", structuredClone(state));
  const tokens = new Map<
    string,
    { id: string; expires: number; kind: "local" | "session" }
  >();
  const disabled = new Set<(id: string) => void>();
  function notifyDisabled(id: string) {
    // Revocation is already committed. Every subscriber must receive it.
    for (const callback of [...disabled]) {
      try {
        void Promise.resolve(callback(id)).catch(() => {});
      } catch {
        // Another subscriber may still need to stop an active session.
      }
    }
  }
  function revoke(id: string) {
    for (const [k, v] of tokens) if (v.id === id) tokens.delete(k);
  }
  function commit(next: State) {
    store.set("identity", structuredClone(next));
    state = next;
  }
  function account(id: string, s = state) {
    const u = s.users.find((x) => x.id === id);
    check(u);
    return u;
  }
  function active(id: string) {
    const u = account(id);
    check(u.enabled);
    return u;
  }
  function ranks(u: User, s = state) {
    return s.roles
      .filter((r) => r.id === everyone || u.roles.includes(r.id))
      .sort((a, b) => b.priority - a.priority);
  }
  function level(u: User) {
    return state.owner === u.id ? Infinity : ranks(u)[0]!.priority;
  }
  function allowed(id: string, key: string) {
    const user = state.users.find((u) => u.id === id);
    if (!user?.enabled) return false;
    const roles = ranks(user);
    if (id === state.owner || roles.some(admin)) return true;
    return (
      roles
        .map((r) => field(r.permissions, key))
        .find((v) => v !== undefined) === "allow"
    );
  }
  function manage(actor: string, key: string, target?: string) {
    check(state.owner && allowed(actor, key));
    if (target !== undefined)
      check(level(active(actor)) > level(account(target)));
  }
  function issue(id: string, kind: "session" | "local") {
    active(id);
    const time = now();
    for (const [k, t] of tokens) if (t.expires <= time) tokens.delete(k);
    const raw = randomBytes(32).toString("hex");
    tokens.set(digest(raw), {
      id,
      kind,
      expires: time + (kind === "local" ? 300000 : sessionMs),
    });
    return raw;
  }
  function consume(raw: string, kind: "session" | "local") {
    const key = digest(raw),
      t = tokens.get(key);
    if (!t || t.kind !== kind) return;
    if (kind === "local" || t.expires <= now()) tokens.delete(key);
    if (t.expires > now()) return view(active(t.id));
  }
  async function hash(
    password: string,
    params: Omit<Credential, "hash"> = {
      algorithm: "argon2id",
      salt: randomBytes(16).toString("hex"),
      memory: 19456,
      passes: 2,
      parallelism: 1,
    },
  ): Promise<Credential> {
    check(
      typeof password === "string" &&
        password.length > 0 &&
        password.length <= 4096,
    );
    const { algorithm, salt, memory, passes, parallelism } = params;
    const key = await new Promise<Buffer>((resolve, reject) =>
      argon2(
        algorithm,
        {
          message: password,
          nonce: Buffer.from(salt, "hex"),
          memory,
          passes,
          parallelism,
          tagLength: 32,
        },
        (err, result) => (err ? reject(err) : resolve(result)),
      ),
    );
    try {
      return {
        algorithm,
        salt,
        memory,
        passes,
        parallelism,
        hash: createHmac("sha256", pepper).update(key).digest("hex"),
      };
    } finally {
      key.fill(0);
    }
  }
  async function verify(user: Account | undefined, password: string) {
    const credential = user?.credential;
    const candidate = await hash(password, credential);
    return !!(
      credential &&
      user?.enabled &&
      state.users.includes(user) &&
      timingSafeEqual(
        Buffer.from(candidate.hash, "hex"),
        Buffer.from(credential.hash, "hex"),
      )
    );
  }
  function validName(name: string) {
    check(
      typeof name === "string" &&
        name.trim() === name &&
        name.length > 0 &&
        name.length <= 128 &&
        !state.users.some((u) => u.name === name),
    );
  }
  function setRole(actor: string, id: string, role: Role | null) {
    const self = active(actor),
      top = level(self),
      old = state.roles.find((r) => r.id === id);
    if (state.owner) manage(actor, "identity.roles.manage");
    else check(id === everyone && role);
    check(
      id && (!old || old.priority < top || (!state.owner && id === everyone)),
    );
    const s = structuredClone(state);
    s.roles = s.roles.filter((r) => r.id !== id);
    if (role) {
      check(
        typeof role.id === "string" &&
          role.id === id &&
          role.name.trim() &&
          Number.isSafeInteger(role.priority) &&
          (role.priority < top || (!state.owner && id === everyone)) &&
          (id === everyone ? role.priority === 0 : role.priority > 0),
      );
      check(
        !s.roles.some((r) => r.priority === role.priority) &&
          Object.values(role.permissions).every(
            (v) => v === "allow" || v === "deny",
          ),
      );
      check(
        Object.values(role.allowances ?? {}).every(
          (v) => v === "unlimited" || (Number.isSafeInteger(v) && v >= 0),
        ),
      );
      check(id !== everyone || !admin(role));
      s.roles.push(structuredClone(role));
    } else {
      check(old && id !== everyone);
      for (const u of s.users) u.roles = u.roles.filter((r) => r !== id);
    }
    if (state.owner && !allowed(actor, administrator)) {
      check(!old || !admin(old));
      check(!role || !admin(role));
      check(!old?.allowances && !role?.allowances);
      for (const r of [old, role])
        if (r)
          for (const k of Object.keys(r.permissions)) check(allowed(actor, k));
    }
    for (const r of s.roles)
      if (admin(r))
        check(
          s.roles.every((other) => admin(other) || other.priority < r.priority),
        );
    commit(s);
  }
  function external(provider: string, externalId: string) {
    return state.users.find((u) =>
      u.links.some(
        (l) => l.provider === provider && l.externalId === externalId,
      ),
    );
  }
  return {
    get owner() {
      return state.owner;
    },
    get single() {
      return state.owner ? undefined : view(state.users[0]!);
    },
    users: () => state.users.map(view),
    memberIds(roleIds: Iterable<string>) {
      const selected = new Set(roleIds);
      return state.users
        .filter(
          (u) =>
            selected.has(everyone) || u.roles.some((id) => selected.has(id)),
        )
        .map((u) => u.id);
    },
    roles: () => structuredClone(state.roles),
    allowed,
    setRole,
    allowance(id: string, key: string) {
      return ranks(active(id))
        .map((r) => field(r.allowances, key))
        .find((v) => v !== undefined);
    },
    async setup(name: string, password: string, multi = true) {
      const start = state;
      check(!state.owner && !state.users[0]!.credential);
      if (name !== state.users[0]!.name) validName(name);
      const credential = await hash(password);
      check(start === state);
      const s = structuredClone(state),
        u = s.users[0]!;
      u.name = name;
      u.credential = credential;
      if (multi) s.owner = u.id;
      commit(s);
      tokens.clear();
      return view(u);
    },
    async enable(password: string) {
      const u = state.users[0]!;
      check(!state.owner && (await verify(u, password)));
      commit({ ...state, owner: u.id });
      tokens.clear();
    },
    async create(actor: string, name: string, password: string) {
      const credential = await hash(password);
      manage(actor, "identity.users.create");
      validName(name);
      const u: Account = {
        id: randomUUID(),
        name,
        enabled: true,
        roles: [],
        links: [],
        credential,
      };
      commit({ ...state, users: [...state.users, u] });
      return view(u);
    },
    assign(actor: string, id: string, roles: string[]) {
      manage(actor, "identity.roles.manage", id);
      const s = structuredClone(state),
        u = account(id, s);
      check(
        Array.isArray(roles) &&
          roles.every(
            (k) =>
              k !== everyone &&
              s.roles.some(
                (r) => r.id === k && r.priority < level(active(actor)),
              ),
          ),
      );
      if (!allowed(actor, administrator)) {
        for (const r of s.roles.filter(
          (r) => roles.includes(r.id) || u.roles.includes(r.id),
        )) {
          check(!r.allowances);
          for (const k of Object.keys(r.permissions)) check(allowed(actor, k));
        }
      }
      u.roles = [...new Set(roles)];
      commit(s);
    },
    onDisabled(callback: (id: string) => void) {
      disabled.add(callback);
      return () => {
        disabled.delete(callback);
      };
    },
    setEnabled(actor: string, id: string, enabled: boolean) {
      manage(actor, "identity.users.manage", id);
      check(typeof enabled === "boolean");
      const s = structuredClone(state);
      account(id, s).enabled = enabled;
      commit(s);
      revoke(id);
      if (!enabled) notifyDisabled(id);
    },
    deleteUser(actor: string, id: string) {
      manage(actor, "identity.users.delete", id);
      commit({ ...state, users: state.users.filter((u) => u.id !== id) });
      revoke(id);
      notifyDisabled(id);
    },
    async transfer(actor: string, id: string, password: string) {
      check(
        state.owner === actor &&
          id !== actor &&
          (await verify(active(actor), password)) &&
          state.owner === actor,
      );
      check(active(id).credential);
      commit({ ...state, owner: id });
      tokens.clear();
    },
    async resetPassword(actor: string, id: string, password: string) {
      const credential = await hash(password);
      manage(actor, "identity.users.reset", id);
      const s = structuredClone(state);
      account(id, s).credential = credential;
      commit(s);
      revoke(id);
    },
    async changePassword(id: string, current: string, replacement: string) {
      const u = active(id);
      check(await verify(u, current));
      const credential = await hash(replacement);
      check(state.users.includes(u));
      const s = structuredClone(state);
      account(id, s).credential = credential;
      commit(s);
      revoke(id);
    },
    async login(name: string, password: string, proof?: unknown) {
      const u = state.users.find((x) => x.name === name);
      if (!(await verify(u, password)) || !u) return undefined;
      if (
        options.secondFactor &&
        (await options.secondFactor(view(u), proof)) !== true
      )
        return undefined;
      return state.users.includes(u) ? issue(u.id, "session") : undefined;
    },
    session: (token: string) => consume(token, "session"),
    logout: (token: string) => tokens.delete(digest(token)),
    revoke,
    localLink: () => issue(state.owner ?? state.users[0]!.id, "local"),
    exchange(token: string) {
      const u = consume(token, "local");
      return u ? issue(u.id, "session") : undefined;
    },
    linkVerified(id: string, provider: string, externalId: string) {
      active(id);
      check(
        provider.trim() && externalId.trim() && !external(provider, externalId),
      );
      const s = structuredClone(state);
      account(id, s).links.push({ provider, externalId });
      commit(s);
    },
    unlink(id: string, provider: string, externalId: string) {
      check(external(provider, externalId)?.id === id);
      const s = structuredClone(state);
      account(id, s).links = account(id, s).links.filter(
        (l) => l.provider !== provider || l.externalId !== externalId,
      );
      commit(s);
      revoke(id);
    },
    resolve(provider: string, externalId: string) {
      const u = external(provider, externalId);
      return u?.enabled ? view(u) : undefined;
    },
  };
}

/** A host issues a code for an authenticated account, then redeems it from a verified external event. */
export function accountLinks(
  accounts: Pick<
    ReturnType<typeof identity>,
    "resolve" | "linkVerified" | "unlink" | "users" | "onDisabled"
  >,
  provider: string,
  authorize: (id: string) => boolean,
  now = Date.now,
) {
  if (!provider.trim()) throw Error("Missing provider");
  const pending = new Map<
    string,
    { id: string; external: string; expires: number }
  >();
  function revoke(id: string) {
    for (const [hash, entry] of pending)
      if (entry.id === id) pending.delete(hash);
  }
  const detach = accounts.onDisabled(revoke);
  let closed = false;
  function permitted(id: string) {
    if (
      closed ||
      !accounts.users().some((u) => u.id === id && u.enabled) ||
      authorize(id) !== true
    )
      throw Error("Link unavailable");
  }
  return {
    issue(id: string, external: string) {
      permitted(id);
      if (
        !external.trim() ||
        external.length > 128 ||
        accounts.resolve(provider, external)
      )
        throw Error("Link unavailable");
      const time = now();
      for (const [key, item] of pending)
        if (item.expires <= time) pending.delete(key);
      revoke(id);
      const code = randomBytes(24).toString("base64url");
      pending.set(digest(code), { id, external, expires: time + 300000 });
      return code;
    },
    redeem(external: string, code: string) {
      const hash = digest(code),
        item = pending.get(hash);
      if (!item || item.external !== external || item.expires <= now())
        throw Error("Link unavailable");
      pending.delete(hash);
      permitted(item.id);
      accounts.linkVerified(item.id, provider, external);
    },
    unlink(id: string, external: string) {
      if (closed) throw Error("Link unavailable");
      accounts.unlink(id, provider, external);
      revoke(id);
    },
    close() {
      closed = true;
      detach();
      pending.clear();
    },
  };
}
