export function synchronous<T>(value: T): T {
  if (typeof (value as { then?: unknown } | null)?.then === "function") {
    void Promise.resolve(value).catch(() => {});
    throw TypeError("Expected a synchronous callback");
  }
  return value;
}
