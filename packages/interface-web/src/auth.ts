import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { WebAuth } from "./tasks.js";

// Bind sessions to this listener. A local exchange cannot authorize a proxy listener.
export function sessions(auth: WebAuth, local: boolean) {
  const key = randomBytes(32);
  const mac = (raw: string) =>
    createHmac("sha256", key).update(raw).digest("hex");
  function unwrap(value: string) {
    const tag = value.slice(0, 64),
      raw = value.slice(64);
    if (
      !raw ||
      !/^[a-f0-9]{64}$/.test(tag) ||
      !timingSafeEqual(Buffer.from(tag), Buffer.from(mac(raw)))
    )
      return;
    return raw;
  }
  function resolve(value: string) {
    const token = unwrap(value);
    if (!token) return;
    const user = auth.session(token);
    if (user?.id.trim() && auth.canUse(user.id) === true) return user;
  }
  function logout(value: string) {
    const token = unwrap(value);
    if (token) auth.logout(token);
  }
  let attempts: number[] = [];
  let busy = 0;
  async function login(body: Record<string, unknown>, exchange: boolean) {
    const { name, password, proof, link } = body;
    if (exchange && (!local || !auth.exchange || typeof link !== "string"))
      return { status: 403 };
    if (
      !exchange &&
      (typeof name !== "string" ||
        typeof password !== "string" ||
        name.length > 128 ||
        password.length > 4096 ||
        !name ||
        !password)
    )
      return { status: 400 };
    const now = Date.now();
    attempts = attempts.filter((t) => now - t < 60000);
    if (busy >= 2 || attempts.length >= 20) return { status: 429 };
    attempts.push(now);
    busy++;
    try {
      const token = exchange
        ? auth.exchange!(link as string)
        : await auth.login(name as string, password as string, proof);
      if (!token) return { status: 401 };
      const user = auth.session(token);
      if (!user?.id.trim() || auth.canUse(user.id) !== true) {
        auth.logout(token);
        return { status: 403 };
      }

      return { status: 200, token: mac(token) + token };
    } finally {
      busy--;
    }
  }
  return { resolve, logout, login };
}
