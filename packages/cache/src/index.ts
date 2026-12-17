import { isDeepStrictEqual } from "node:util";

export interface CacheEntry<T> {
  id: string;
  value: T;
  expires: number;
  created: number;
}
export interface CacheStore<T> {
  get(id: string): CacheEntry<T> | undefined;
  set(id: string, entry: CacheEntry<T>): unknown;
  delete(id: string): unknown;
  values(): Iterable<CacheEntry<T>>;
}
export interface CacheOptions<T> {
  ttlMs: number;
  maxEntries?: number;
  maxBytes?: number;
  store?: CacheStore<T>;
  now?: () => number;
  onError?: (error: unknown) => void;
}
export interface CacheRequest {
  scope: string;
  key: string;
  mode?: "default" | "refresh" | "no-store";
  authorize?: () => boolean | Promise<boolean>;
}
function positive(n: number) {
  if (!Number.isSafeInteger(n) || n <= 0)
    throw RangeError("Expected a positive integer");
  return n;
}
function idOf({ scope, key }: CacheRequest) {
  if (!scope.trim() || !key.trim()) throw Error("Expected cache scope and key");
  return JSON.stringify([scope, key]);
}
function bytes(entry: unknown) {
  return Buffer.byteLength(JSON.stringify(entry));
}
export function createCache<T>(options: CacheOptions<T>) {
  const { store = new Map<string, CacheEntry<T>>(), now = Date.now } = options;
  const ttl = positive(options.ttlMs),
    count = positive(options.maxEntries ?? 256),
    limit = positive(options.maxBytes ?? 8 * 1024 * 1024);
  const pending = new Map<string, { refresh: boolean; promise: Promise<T> }>();
  function report(error: unknown) {
    try {
      void Promise.resolve(options.onError?.(error)).catch(() => {});
    } catch {
      /* Cache diagnostics are best effort. */
    }
  }
  function invalidate(request: Pick<CacheRequest, "scope" | "key">) {
    const id = idOf(request);
    pending.delete(id);
    store.delete(id);
  }
  function prune() {
    const time = now();
    const entries = [...store.values()].sort((a, b) => a.created - b.created);
    let size = 0;
    const live = [];
    for (const entry of entries) {
      if (entry.expires <= time) store.delete(entry.id);
      else {
        const length = bytes(entry);
        size += length;
        live.push({ id: entry.id, length });
      }
    }
    for (let i = 0; size > limit || live.length - i > count; i++) {
      const entry = live[i]!;
      store.delete(entry.id);
      size -= entry.length;
    }
  }
  function save(id: string, value: T) {
    const created = now(),
      expires = created + ttl;
    if (!Number.isSafeInteger(expires)) throw RangeError("Invalid expiration");
    const entry = { id, value, created, expires };
    const json = JSON.stringify(entry);
    const copy = JSON.parse(json);
    if (!isDeepStrictEqual(entry, copy))
      throw Error("Expected JSON-compatible cache value");
    if (Buffer.byteLength(json) > limit) {
      store.delete(id);
      return;
    }
    store.set(id, copy);
    prune();
  }
  async function load(
    request: CacheRequest,
    loader: () => T | Promise<T>,
  ): Promise<T> {
    const id = idOf(request),
      mode = request.mode ?? "default";
    const check = async () => {
      if (request.authorize && (await request.authorize()) !== true)
        throw Error("Cache access denied");
    };
    if (request.authorize) await check();
    if (mode === "no-store") {
      const value = await loader();
      if (request.authorize) await check();
      return value;
    }
    if (mode !== "refresh" && mode !== "default")
      throw Error("Invalid cache mode");
    const previous = pending.get(id);
    if (previous && (mode === "default" || previous.refresh)) {
      const value = await previous.promise;
      if (request.authorize) await check();
      return structuredClone(value);
    }
    if (mode === "default") {
      try {
        const hit = store.get(id);
        if (hit && hit.id === id && hit.expires > now())
          return structuredClone(hit.value);
        if (hit) store.delete(id);
      } catch (error) {
        report(error);
      }
    }
    // A refresh supersedes older in-flight reads. Invalidation detaches writers.
    const promise = Promise.resolve().then(loader);
    const current = { refresh: mode === "refresh", promise };
    pending.set(id, current);
    try {
      const value = await promise;
      if (request.authorize) await check();
      if (
        pending.get(id) === current &&
        !(
          value &&
          typeof value === "object" &&
          "ok" in value &&
          value.ok === false
        )
      ) {
        try {
          save(id, value);
        } catch (error) {
          report(error);
        }
      }
      return structuredClone(value);
    } finally {
      if (pending.get(id) === current) pending.delete(id);
    }
  }
  async function loadTool(
    tool: { name: string; cacheable?: boolean },
    request: CacheRequest & { authorize: () => boolean | Promise<boolean> },
    loader: () => T | Promise<T>,
  ) {
    if (typeof request.authorize !== "function")
      throw Error("Expected Tool authorization");
    return load(
      {
        ...request,
        key: toolKey(tool.name, request.key),
        ...(tool.cacheable !== true && { mode: "no-store" as const }),
      },
      loader,
    );
  }
  return { load, loadTool, invalidate, prune };
}
export function toolKey(name: string, key: string) {
  if (!name.trim() || !key.trim()) throw Error("Invalid Tool key");
  return JSON.stringify([name, key]);
}
