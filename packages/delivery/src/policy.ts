import type {
  Context,
  Envelope,
  Item,
  Options,
  Recipient,
  Result,
} from "./types.js";
export function number(n: number) {
  if (!Number.isSafeInteger(n) || n < 0)
    throw RangeError("Expected nonnegative integer");
  return n;
}
export function text(s: string) {
  if (typeof s !== "string" || !s.trim())
    throw Error("Expected nonempty identifier");
  return s;
}
export function adapter(
  options: Options,
  r: { adapter: string; policy?: Recipient["policy"] },
) {
  const a = Object.hasOwn(options.adapters, r.adapter)
    ? options.adapters[r.adapter]
    : undefined;
  if (!a || typeof a.send !== "function") throw Error("Unknown adapter");
  if (r.policy?.mode === "idempotent" && a.idempotent !== true)
    throw Error("Adapter must support idempotency keys");
  return a;
}
function fields(value: object, allowed: string[]) {
  if (Object.keys(value).some((k) => !allowed.includes(k)))
    throw TypeError("Unexpected delivery field");
}
export function validate(e: Envelope, o: Options) {
  fields(e, [
    "id",
    "owner",
    "contentId",
    "at",
    "expiresAt",
    "destinations",
    "success",
  ]);
  if (!Array.isArray(e.destinations)) throw Error("Expected destinations");
  text(e.id);
  text(e.owner);
  text(e.contentId);
  number(e.at);
  if (e.expiresAt !== undefined && number(e.expiresAt) <= e.at)
    throw Error("Invalid expiry");
  const seen = new Set<string>();
  for (const d of e.destinations) {
    fields(d, ["target", "adapter", "policy"]);
    if (seen.has(text(d.target))) throw Error("Duplicate destination");
    seen.add(d.target);
    text(d.adapter);
    adapter(o, d);
    const p = d.policy ?? {};
    fields(p, [
      "mode",
      "maxRetries",
      "delayMs",
      "factor",
      "jitterMs",
      "denied",
      "completeOn",
    ]);
    if (
      ![
        "at-most-once",
        "at-least-once",
        "manual",
        "idempotent",
        "custom",
      ].includes(p.mode ?? "at-most-once") ||
      (p.mode === "custom" && !o.retry)
    )
      throw Error("Invalid retry policy");
    if (
      !["accepted", "delivered"].includes(p.completeOn ?? "accepted") ||
      !["cancel", "block", "defer"].includes(p.denied ?? "block")
    )
      throw Error("Invalid delivery policy");
    for (const n of [p.maxRetries, p.delayMs, p.jitterMs])
      if (n !== undefined) number(n);
    if (p.factor !== undefined && (!Number.isFinite(p.factor) || p.factor < 1))
      throw Error("Invalid backoff");
  }
  if (!seen.size) throw Error("Empty delivery");
  if (typeof e.success === "object") {
    fields(e.success, ["required"]);
    if (
      !Array.isArray(e.success.required) ||
      !e.success.required.length ||
      e.success.required.some((x) => !seen.has(x))
    )
      throw Error("Unknown required destination");
  } else if (
    !["any", "all", "custom"].includes(e.success ?? "all") ||
    (e.success === "custom" && !o.success)
  )
    throw Error("Invalid success policy");
}
export function context(
  item: Item,
  r: Recipient,
  attempt = r.attempts,
): Context {
  const { id, owner, contentId } = item.envelope;
  return {
    id,
    owner,
    contentId,
    target: r.target,
    adapter: r.adapter,
    attempt,
    idempotencyKey: r.key,
  };
}
export function schedule(
  o: Options,
  item: Item,
  r: Recipient,
  result: Result,
  now: number,
) {
  delete r.next;
  r.quarantined = false;
  if (result.status !== "failed" && result.status !== "unknown") return;
  const p = r.policy ?? {},
    mode = p.mode ?? "at-most-once";
  const eligible =
    mode === "custom"
      ? o.retry?.(context(item, r), result) === true
      : mode !== "manual" &&
        (result.status === "failed" ||
          mode === "at-least-once" ||
          mode === "idempotent");
  if (
    !eligible ||
    ("retryable" in result && result.retryable === false) ||
    r.attempts > (p.maxRetries ?? 0)
  ) {
    r.quarantined = true;
    return;
  }
  const jitter = Math.floor((o.random ?? Math.random)() * (p.jitterMs ?? 0));
  const delay =
    Math.ceil((p.delayMs ?? 0) * Math.pow(p.factor ?? 1, r.attempts - 1)) +
    jitter;
  const at = number(
    now +
      Math.max(
        number(delay),
        number("retryAfterMs" in result ? (result.retryAfterMs ?? 0) : 0),
      ),
  );
  if (item.envelope.expiresAt !== undefined && at >= item.envelope.expiresAt) {
    r.quarantined = true;
    return;
  }
  r.next = at;
}
export function success(item: Item, o: Options) {
  const policy = item.envelope.success ?? "all";
  const ok = (r: Recipient) =>
    r.status === "delivered" ||
    (r.status === "accepted" && r.policy?.completeOn !== "delivered");
  if (policy === "custom") return o.success?.(structuredClone(item)) === true;
  if (policy === "any") return item.recipients.some(ok);
  if (policy === "all") return item.recipients.every(ok);
  return policy.required.every((t) =>
    item.recipients.some((r) => r.target === t && ok(r)),
  );
}
