import { createHash } from "node:crypto";

/** Order admission per channel without serializing unrelated channels or replies. */
export function discordIntake(onError: (error: unknown, sourceId: string) => void) {
  const lanes = new Map<string, Promise<void>>();
  return (channelId: string, action: () => void | Promise<void>, sourceId: string) => {
    const pending = lanes.get(channelId) ?? Promise.resolve();
    const current = pending.then(action).catch(error => onError(error, sourceId));
    const settled = current.then(() => {}, () => {});
    lanes.set(channelId, settled);
    void settled.then(() => {
      if (lanes.get(channelId) === settled) lanes.delete(channelId);
    });
    return current;
  };
}

/** Use a stable occurrence ID, scoped to a destination by the host. */
export function discordNotification(id: string, content: string, users: readonly string[] = []) {
  if (!id.trim()) throw Error("Missing occurrence ID");
  return {
    content, nonce: createHash("sha256").update(id).digest("hex").slice(0, 24),
    enforceNonce: true, allowedMentions: {parse: [] as never[], users: [...users]},
  };
}

export function discordImageFilter(options: {
  maxBytes: number; origins: readonly string[]; types: readonly string[];
}) {
  const {maxBytes, origins, types} = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw RangeError("Invalid size");
  return (file: {url: string; size: number; contentType?: string | null}) => {
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxBytes ||
        !types.includes(file.contentType ?? "")) return false;
    try {
      const url = new URL(file.url);
      return url.protocol === "https:" && !url.username && !url.password &&
        origins.includes(url.origin) && url.pathname.startsWith("/attachments/");
    } catch { return false; }
  };
}
