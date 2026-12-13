import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile } from "node:fs/promises";
import { randomBytes, createHash } from "node:crypto";
import type {
  Approval,
  Agent,
  Handle,
  Identity,
  Message,
  Permission,
  Result,
} from "hargeness";
import type {
  WebOptions,
  WebServer,
  RunView,
  Development,
  HistoryItem,
} from "./types.js";
export type * from "./types.js";

const nonce = () => randomBytes(24).toString("base64url");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const owner = (w: Identity) =>
  JSON.stringify([w.scope, w.principal, w.audience]);
class HttpError extends Error {
  constructor(readonly status: number) {
    super();
  }
}
function requireThat(ok: unknown, status = 403): asserts ok {
  if (!ok) throw new HttpError(status);
}
async function body(req: IncomingMessage, keys: string[]) {
  requireThat(req.headers["content-type"] === "application/json", 415);
  const data: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    requireThat(bytes <= 65536, 413);
    data.push(chunk);
  }
  try {
    const value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(data)),
    );
    requireThat(
      value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length === keys.length &&
        keys.every(
          (k) => Object.hasOwn(value, k) && typeof value[k] === "string",
        ),
      400,
    );
    return value as Record<string, string>;
  } catch {
    throw new HttpError(400);
  }
}
function json(res: ServerResponse, data: unknown) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(data));
}
type Pending = {
  challenge: string;
  approval: Approval;
  finish: (p: Permission) => void;
};
type Job = {
  fingerprint: string;
  handle: Handle;
  status: RunView["status"];
  pending: Map<string, Pending>;
  result?: Result;
  cancelled?: boolean;
  preview: string;
  progress: string[];
};
type Session = {
  key: string;
  csrf: string;
  expires: number;
  last: number;
  history: { intent: string; messages: Message[] }[];
  runs: Map<string, { expires: number; job?: Job }>;
};
function cancel(job: Job) {
  if (job.result) return;
  job.cancelled = true;
  for (const p of job.pending.values()) p.finish("deny");
  job.handle.cancel();
}
function revoke(s: Session) {
  for (const { job } of s.runs.values()) if (job) cancel(job);
}
// Keep the live session on the same side of the publication boundary for
// history, details and downloads, even while a commit response is in flight.
function publication(row: HistoryItem, job?: Job) {
  if (job) {
    requireThat(job.handle.id === row.run, 503);
    if (!job.result)
      return { status: job.status, code: null, patchAvailable: false };
    const result = job.result;
    requireThat(
      row.status === result.kind &&
        row.code === ("code" in result ? result.code : null),
      503,
    );
  }
  return {
    status: row.status,
    code: row.code,
    patchAvailable: row.status === "done" && row.patchAvailable,
  };
}
function view(job: Job) {
  const r = job.result;
  return {
    run: job.handle.id,
    status: job.status,
    progress: job.progress,
    text: r && "text" in r ? r.text.slice(0, 100000) : job.preview,
    code: r && "code" in r ? r.code : undefined,
    approvals: [...job.pending.values()].map(({ challenge, approval }) => ({
      challenge,
      expiresMs: approval.expiresMs,
      plan: approval.plan,
    })),
    attempts: r?.attempts.map((a) => ({
      input: a.evidence.usage?.input ?? null,
      output: a.evidence.usage?.output ?? null,
    })),
    operations: r?.operations
      .filter((o) => o.status === "unknown")
      .map((o) => o.id),
  };
}
export function webInterface({
  origin,
  authenticate,
  allowed,
  notice = "Local preview",
}: WebOptions): WebServer {
  const url = new URL(origin);
  requireThat(
    url.origin === origin &&
      url.protocol === "http:" &&
      url.hostname === "127.0.0.1" &&
      url.port,
  );
  const sessions = new Map<string, Session>();
  let dev: Development | undefined;
  let agent: Agent,
    session: string,
    started = false,
    closing = false;
  let sweep: ReturnType<typeof setInterval> | undefined;
  const assets = new Map([
    ["/", ["index.html", "text/html"]],
    ["/app.js", ["app.js", "text/javascript"]],
    ["/style.css", ["style.css", "text/css"]],
  ]);
  function expire() {
    for (const [id, s] of sessions) {
      if (Date.now() >= s.expires) {
        revoke(s);
        sessions.delete(id);
        continue;
      }
      if (Date.now() - s.last >= 20000) revoke(s);
      for (const [key, x] of s.runs)
        if (x.expires <= Date.now() && (!x.job || x.job.result))
          s.runs.delete(key);
    }
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    requireThat(!closing && req.headers.host === url.host);
    const path = req.url ?? "",
      post = req.method === "POST";
    requireThat(post || req.method === "GET", 405);
    if (post || req.headers.origin) requireThat(req.headers.origin === origin);
    const asset = assets.get(path);
    if (asset && !post) {
      res.setHeader("Content-Type", asset[1] + "; charset=utf-8");
      res.end(
        await readFile(new URL("../public/" + asset[0], import.meta.url)),
      );
      return;
    }
    const auth = req.headers.authorization;
    requireThat(auth && auth.startsWith("Bearer ") && auth.length <= 1024, 401);
    const token = auth.slice(7),
      id = hash(token);
    const who = await Promise.resolve()
      .then(() => authenticate(token))
      .catch(() => null);
    if (
      !who ||
      ![who.scope, who.principal, who.audience].every(
        (x) => typeof x === "string" && x.trim(),
      )
    ) {
      const existing = sessions.get(id);
      if (existing) revoke(existing);
      sessions.delete(id);
      throw new HttpError(401);
    }
    const key = owner(who);
    expire();
    if (post && path === "/session") {
      await body(req, []);
      requireThat(sessions.size < 16 || sessions.has(id), 429);
      const old = sessions.get(id);
      if (old && old.key !== key) {
        revoke(old);
        sessions.delete(id);
      }
      const s = sessions.get(id) ?? {
        key,
        csrf: nonce(),
        expires: Date.now() + 3600000,
        last: Date.now(),
        history: [],
        runs: new Map(),
      };
      sessions.set(id, s);
      s.last = Date.now();
      json(res, { csrf: s.csrf, notice, development: !!dev });
      return;
    }
    const s = sessions.get(id);
    requireThat(s && s.key === key && req.headers["x-csrf-token"] === s.csrf);
    const current = () =>
      requireThat(
        !closing &&
          sessions.get(id) === s &&
          s!.expires > Date.now() &&
          Date.now() - s!.last < 20000,
      );
    const permit = async (
      action: Parameters<WebOptions["allowed"]>[1],
      intent: string,
    ) => {
      const granted = await Promise.resolve()
        .then(() => allowed(who, action, intent))
        .catch(() => false);
      if (!granted && action === "view") {
        const job = s.runs.get(intent)?.job;
        if (job) cancel(job);
      }
      requireThat(granted === true);
      current();
    };
    if (path === "/heartbeat" && post) {
      await body(req, []);
      expire();
      s.last = Date.now();
      json(res, {});
      return;
    }
    if (dev && path === "/history" && !post) {
      const items = [];
      for (const row of await dev.recent(who)) {
        await permit("view", row.intent);
        items.push({
          intent: row.intent,
          run: row.run,
          ...publication(row, s.runs.get(row.intent)?.job),
          acceptedMs: row.acceptedMs,
          completedOps: row.completedOps,
          otherOps: row.otherOps,
        });
      }
      const usage = await dev.report(who);
      current();
      json(res, { items, usage });
      return;
    }
    if (path === "/intents" && post) {
      await body(req, []);
      const intent = nonce();
      await permit("submit", intent);
      requireThat(s.runs.size < 128, 429);
      s.runs.set(intent, { expires: Date.now() + 120000 });
      json(res, { intent });
      return;
    }
    if (path === "/runs" && post) {
      const { intent, text } = await body(req, ["intent", "text"]);
      requireThat(intent && text?.trim() && text.length <= 16000, 400);
      await permit("submit", intent);
      const slot = s.runs.get(intent);
      requireThat(slot && slot.expires > Date.now(), 404);
      if (dev && !slot.job) {
        const stored = await dev.lookup(who, intent);
        current();
        requireThat(slot.job || !stored, 409);
      }
      const history = s.history;
      const authorizeHistory = async () => {
        const visible = await Promise.all(
          history.map(async (turn) => {
            const source = s.runs.get(turn.intent);
            if (!source || source.expires <= Date.now()) return false;
            try {
              return (await allowed(who, "view", turn.intent)) === true;
            } catch {
              return false;
            }
          }),
        );
        current();
        if (history !== s.history) return false;
        // Later answers can quote earlier ones. Discard the whole context
        // when its sources are no longer readable.
        if (visible.every(Boolean)) return true;
        s.history = [];
        return false;
      };
      const reuse =
        !slot.job && history.length > 0 && (await authorizeHistory());
      // A concurrent submission can have claimed this slot during authorization.
      requireThat(slot.expires > Date.now(), 404);
      const fingerprint = hash(text!);
      if (slot.job) {
        requireThat(slot.job.fingerprint === fingerprint, 409);
        if (dev) requireThat(await slot.job.handle.admitted, 409);
        json(res, { run: slot.job.handle.id });
        return;
      }
      requireThat(
        ![...s.runs.values()].some((x) => x.job && !x.job.result),
        409,
      );
      current();
      const handle = agent.run({
        input: text!,
        intent,
        session,
        identity: who,
        receivedMs: Date.now(),
        pureOnly: !dev,
        ...(reuse &&
          history === s.history && {
            history: history.flatMap((turn) => turn.messages),
            authorizeHistory,
          }),
        onText: (part) => {
          if (!job.result && !job.cancelled)
            job.preview = (job.preview + part).slice(0, 100000);
        },
      });
      const job: Job = {
        fingerprint,
        handle,
        status: "accepted",
        pending: new Map(),
        preview: "",
        progress: [],
      };
      slot.job = job;
      slot.expires = Date.now() + 900000;
      handle.on((e) => {
        if (!job.result && e.type === "started") job.status = "running";
        if (dev && (e.type === "attempt" || e.type === "tool"))
          job.progress.push(
            e.type === "attempt" ? "モデル呼び出し" : "ツール " + e.status,
          );
      });
      void handle.result.then((r) => {
        job.status = r.kind;
        job.result =
          "history" in r
            ? { ...r, history: [], text: r.text.slice(0, 100000) }
            : r;
        for (const p of job.pending.values()) p.finish("deny");
        if (
          r.kind === "done" &&
          r.text &&
          r.text.length <= 100000 &&
          !job.cancelled
        ) {
          const messages: Message[] = [
            { role: "user", content: [{ kind: "text", text: text! }] },
            {
              role: "assistant",
              calls: [],
              content: [{ kind: "text", text: r.text }],
            },
          ];
          s.history = [...s.history.slice(-5), { intent, messages }];
        }
      });
      if (dev) requireThat(await handle.admitted, 409);
      json(res, { run: handle.id });
      return;
    }
    const match = /^\/runs\/([\w-]+)(?:\/(decision|cancel|patch))?$/.exec(path);
    requireThat(match && post === (!!match[2] && match[2] !== "patch"), 404);
    const intent = match[1]!,
      action = match[2];
    const job = s.runs.get(intent)?.job;
    if (dev && !post) {
      await permit("view", intent);
      const row = await dev.lookup(who, intent);
      current();
      requireThat(row && row.intent === intent, 404);
      const state = publication(row, job);
      if (action === "patch") {
        requireThat(state.patchAvailable, 404);
        await permit("patch", intent);
        const patch = await dev.patch(who, row.run);
        await permit("view", intent);
        await permit("patch", intent);
        json(res, { patch });
        return;
      }
      json(res, {
        ...(job ? view(job) : { ...row, approvals: [] }),
        ...state,
        text:
          job && !job.result
            ? job.preview
            : state.status === "done" || state.status === "limited"
              ? row.text
              : "",
        commands: row.commands,
        completedOps: row.completedOps,
        otherOps: row.otherOps,
      });
      return;
    }
    requireThat(job && action !== "patch", 404);
    if (action === "cancel") {
      await body(req, []);
      await permit("cancel", intent);
      cancel(job);
      json(res, { status: job.status });
      return;
    }
    if (action === "decision") {
      const { challenge, choice } = await body(req, ["challenge", "choice"]);
      requireThat(
        challenge && (choice === "approve" || choice === "deny"),
        400,
      );
      await permit("approve", intent);
      const pending = job.pending.get(challenge);
      requireThat(
        pending &&
          !job.cancelled &&
          !job.result &&
          pending.approval.expiresMs > Date.now(),
        409,
      );
      pending.finish(choice === "approve" ? "allow" : "deny");
      json(res, {});
      return;
    }
    await permit("view", intent);
    json(res, view(job));
  }
  const server = createServer(
    { requestTimeout: 10000, headersTimeout: 10000 },
    (req, res) => {
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'",
      );
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      void handle(req, res).catch((error) => {
        res.statusCode = error instanceof HttpError ? error.status : 403;
        json(res, { error: "rejected" });
      });
    },
  );
  return {
    async start(o) {
      requireThat(
        !started &&
          !closing &&
          (o.mode === "preview" || o.mode === "development") &&
          o.session.trim(),
      );
      if (o.mode === "development") {
        requireThat(
          !o.agent.issues.length &&
            [o.lookup, o.recent, o.patch, o.report].every(
              (f) => typeof f === "function",
            ),
        );
        dev = o;
      }
      agent = o.agent;
      session = o.session;
      started = true;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(Number(url.port), url.hostname, () => {
          server.off("error", reject);
          resolve();
        });
      });
      sweep = setInterval(expire, 1000);
    },
    async approve(a, signal) {
      for (const s of sessions.values()) {
        const job = s.runs.get(a.intent)?.job;
        if (
          !job ||
          !a.operation ||
          !a.planDigest ||
          !a.revision ||
          !Number.isSafeInteger(a.expiresMs) ||
          job.handle.id !== a.run ||
          owner(a) !== s.key ||
          job.cancelled ||
          job.result ||
          signal.aborted ||
          a.expiresMs <= Date.now()
        )
          continue;
        if (
          [...job.pending.values()].some(
            (p) => p.approval.operation === a.operation,
          )
        )
          return "deny";
        return new Promise<Permission>((resolve) => {
          const challenge = nonce();
          const abort = () => finish("deny");
          const timer = setTimeout(abort, a.expiresMs - Date.now());
          function finish(value: Permission) {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
            job!.pending.delete(challenge);
            resolve(value);
          }
          signal.addEventListener("abort", abort, { once: true });
          job.pending.set(challenge, {
            challenge,
            approval: structuredClone(a),
            finish,
          });
        });
      }
      return "deny";
    },
    async close() {
      closing = true;
      clearInterval(sweep);
      for (const s of sessions.values()) revoke(s);
      sessions.clear();
      if (server.listening)
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
    },
  };
}
