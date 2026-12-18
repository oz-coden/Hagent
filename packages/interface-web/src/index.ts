export {
  webHistory,
  linkedMemories,
  type SharedItem,
  type WebSharing,
} from "./discovery.js";
export type { WebUsage } from "./tasks.js";
import { memories } from "./memories.js";
export type { MemoryAccess } from "./memories.js";
import { connections } from "./connections.js";
export type { DiscordAccess } from "./connections.js";
export type {
  WorkspaceOptions,
  Workspace,
  Settings,
  Catalog,
  ResolvedSettings,
  Field,
  ChatSettings,
  Group,
  Value,
} from "@hagent/instructions";
export { webAdmin, type AdminOptions } from "./admin.js";
import { describeImage, type ImageInput } from "@hagent/core";
import { createServer, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { sessions } from "./auth.js";
import { tasks, reportError, type WebOptions } from "./tasks.js";
export type {
  Conversation,
  TaskContext,
  WebAuth,
  WebOptions,
  WebStore,
} from "./tasks.js";

export interface WebHost {
  /** Login URL, or secret launch link when authentication is omitted. */
  url: string;
  close(): Promise<void>;
}

export interface ManagedWebHost extends WebHost {
  /** Atomically pause POSTs when idle. Only the caller holding the returned function can resume. */
  pauseIfIdle(): (() => void) | undefined;
}

export async function serveWeb(options: WebOptions): Promise<ManagedWebHost> {
  const { auth, publicOrigin } = options;
  if (options.memory && !auth && !options.memory.localOwnerId?.trim())
    throw Error("Local memory requires localOwnerId");
  if (options.discord && !auth)
    throw Error("Discord management requires authentication");
  if (
    publicOrigin !== undefined &&
    (!auth ||
      new URL(publicOrigin).origin !== publicOrigin ||
      !publicOrigin.startsWith("https://"))
  )
    throw Error("Public access requires authentication and an HTTPS origin");
  if (auth !== undefined && (!auth || typeof auth.canUse !== "function"))
    throw Error("Invalid Web authentication policy");
  const accounts = auth ? sessions(auth, !publicOrigin) : undefined;
  function page(file: string, type: string) {
    return {
      type,
      data: readFileSync(new URL("../public/" + file, import.meta.url)),
    };
  }
  const pages = new Map([
    ["/", page("index.html", "text/html")],
    ["/memories.js", page("memories.js", "text/javascript")],
    ["/workspace.js", page("workspace.js", "text/javascript")],
    ["/reports.js", page("reports.js", "text/javascript")],
    ["/commands.js", page("commands.js", "text/javascript")],
    ["/marked.js", {
      type: "text/javascript",
      data: readFileSync(new URL(import.meta.resolve("marked"))),
    }],
    ["/markdown.js", page("markdown.js", "text/javascript")],
    ["/app.js", page("app.js", "text/javascript")],
    ["/app.css", page("app.css", "text/css")],
  ]);
  if (auth?.admin) {
    pages.set("/admin", page("admin.html", "text/html"));
    pages.set("/admin.js", page("admin.js", "text/javascript"));
    pages.set("/admin.css", page("admin.css", "text/css"));
  }
  const token = randomBytes(32).toString("hex");
  const streams = new Map<
    ServerResponse,
    { userId: string | undefined; credential: string }
  >();
  function valid(res: ServerResponse) {
    const stream = streams.get(res);
    if (!stream) return false;
    try {
      if (
        !accounts ||
        accounts.resolve(stream.credential)?.id === stream.userId
      )
        return true;
    } catch {
      /* fail closed */
    }
    streams.delete(res);
    res.end();
    return false;
  }
  const waiting = new Set<ServerResponse>();
  const host = tasks(options, (event, owner) => {
    if (!streams.size) return;
    const line = JSON.stringify(event) + "\n";
    for (const [res, { userId }] of streams) {
      if ((owner !== undefined && userId !== owner) || !valid(res)) continue;
      // A slow reader can rejoin from a fresh snapshot.
      if (res.writableNeedDrain) {
        if (!waiting.has(res)) {
          waiting.add(res);
          res.once("drain", () => {
            waiting.delete(res);
            if (!valid(res)) return;
            try {
              res.write(JSON.stringify(host.snapshot(userId)) + "\n");
            } catch (error) {
              res.destroy();
              reportError(options, error);
            }
          });
        }
      } else res.write(line);
    }
  });
  let authority = "",
    origin = "";
  let writes = 0;
  let paused = false;
  const server = createServer(async (req, res) => {
    const end = (status: number) => {
      res.writeHead(status);
      res.end();
    };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (
      !authority ||
      req.headers.host !== authority ||
      (req.headers.origin !== undefined && req.headers.origin !== origin) ||
      (auth && req.method === "POST" && req.headers.origin !== origin)
    )
      return end(403);
    const path = req.url ?? "";
    const page = pages.get(path);
    if (req.method === "GET" && page) {
      res.writeHead(200, { "Content-Type": page.type + "; charset=utf-8" });
      res.end(page.data);
      return;
    }
    const writing = req.method === "POST";
    if (writing && paused) return end(503);
    if (writing) writes++;
    try {
      const credential =
        req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1] ?? "";
      if (
        accounts &&
        req.method === "POST" &&
        (path === "/login" || path === "/exchange")
      ) {
        if (req.headers["content-type"] !== "application/json") return end(415);
        let input = "";
        for await (const chunk of req.setEncoding("utf8")) {
          input += chunk;
          if (input.length > 8192) return end(413);
        }
        let body;
        try {
          body = JSON.parse(input);
        } catch {
          return end(400);
        }
        if (!body || typeof body !== "object" || Array.isArray(body))
          return end(400);
        const result = await accounts.login(body, path === "/exchange");
        if (!result.token) return end(result.status);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ token: result.token }));
        return;
      }
      const user = accounts?.resolve(credential);
      if (accounts ? !user : credential !== token) {
        if (accounts) res.setHeader("X-Hagent-Login", "password");
        return end(401);
      }
      const userId = user?.id;
      if (accounts && req.method === "POST" && path === "/logout") {
        accounts.logout(credential);
        for (const stream of streams.keys()) valid(stream);
        return end(204);
      }
      if (req.method === "GET" && path === "/events") {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.write(
          JSON.stringify({
            ...host.snapshot(userId),
            memoryManager: !!options.memory,
            ...(user && {
              username: user.name,
              discord: !!options.discord,
              admin: auth?.admin?.visible(user.id),
            }),
          }) + "\n",
        );
        streams.set(res, { userId, credential });
        res.once("close", () => {
          streams.delete(res);
          waiting.delete(res);
        });
        return;
      }
      const file = /^\/files\/([\w-]+)\/([\w-]+)\/([\w-]+)$/.exec(path);
      if (req.method === "GET" && file) {
        if (!host.owns(file[1]!, userId)) return end(404);
        const artifact = host.artifact(file[1]!, file[2]!, file[3]!);
        if (!artifact) return end(404);
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition":
            "attachment; filename*=UTF-8''" +
            encodeURIComponent(artifact.name).replaceAll("'", "%27"),
        });
        res.end(Buffer.from(artifact.data, "base64"));
        return;
      }
      if (
        req.method !== "POST" ||
        ![
          "/tasks",
          "/cancel",
          "/forget",
          "/manage",
          "/workspace",
          "/memory",
          "/discord",
          "/history",
          "/command",
        ].includes(path)
      )
        return end(404);
      if (req.headers["content-type"] !== "application/json") return end(415);
      let input = "";
      for await (const chunk of req.setEncoding("utf8")) {
        input += chunk;
        if (
          input.length >
          (path === "/manage" || path === "/memory" ? 65536 : 12 * 1024 * 1024)
        )
          return end(413);
      }
      let body;
      try {
        body = JSON.parse(input);
      } catch {
        return end(400);
      }
      if (!body || typeof body !== "object" || Array.isArray(body))
        return end(400);
      if (accounts && accounts.resolve(credential)?.id !== userId)
        return end(401);
      if (path === "/memory") {
        const ownerId = accounts ? userId : options.memory?.localOwnerId;
        if (!options.memory || !ownerId) return end(403);
        try {
          const source =
            body.action === "remember"
              ? host.memorySource(userId, body.conversationId, body.taskId)
              : undefined;
          const result = memories(options.memory, ownerId, body, source);
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify(result));
        } catch {
          return end(403);
        }
        return;
      }
      if (path === "/discord") {
        if (!options.discord || !accounts || !userId) return end(403);
        try {
          const result = await connections(
            options.discord,
            userId,
            body,
            () => accounts.resolve(credential)?.id === userId,
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch {
          return end(403);
        }
        return;
      }
      if (path === "/workspace") {
        if (!options.workspace) return end(404);
        try {
          host.configure(userId, body);
          return end(204);
        } catch {
          return end(409);
        }
      }
      if (path === "/manage") {
        if (!userId || !auth?.admin) return end(403);
        if (body.action === "remove" && options.store && !options.store.delete)
          return end(409);
        try {
          const result = await auth.admin.handle(userId, body, host.purge);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch {
          return end(403);
        }
        return;
      }
      const { conversationId, taskId, prompt } = body;
      if (
        accounts &&
        conversationId !== undefined &&
        !host.owns(conversationId, userId)
      )
        return end(404);
      if (path === "/command") {
        try {
          const result = await host.command(userId, body);
          if (accounts && accounts.resolve(credential)?.id !== userId)
            return end(401);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        } catch {
          return end(409);
        }
      }
      if (path === "/history") {
        const result = host.history(
          userId,
          conversationId,
          body.action,
          taskId,
          body.lastTaskId,
        );
        if (!result) return end(409);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
        return;
      }
      if (path === "/forget")
        return end(host.forget(conversationId) ? 204 : 409);
      if (path === "/cancel")
        return end(host.cancel(conversationId, taskId) ? 204 : 409);
      if (
        typeof prompt !== "string" ||
        !prompt.trim() ||
        (conversationId !== undefined && typeof conversationId !== "string")
      )
        return end(400);
      let images: ImageInput[] = [];
      if (body.images !== undefined) {
        if (!Array.isArray(body.images) || body.images.length > 4)
          return end(400);
        try {
          images = body.images.map(({ name, data, mimeType }: ImageInput) => {
            const image = { name, data, mimeType, id: crypto.randomUUID() };
            if (typeof name !== "string") throw Error();
            describeImage(image);
            return image;
          });
        } catch {
          return end(400);
        }
      }
      const result = host.submit(
        prompt,
        conversationId,
        body.temporary === true,
        body.follow === true,
        images,
        userId,
        body.group,
        body.once,
        body.resumeFrom,
        body.withReasoning === true,
      );
      if (!result) return end(404);
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (error) {
      if (!res.headersSent) end(500);
      else res.destroy();
      reportError(options, error);
    } finally {
      if (writing) writes--;
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  }).catch(async (error) => {
    await host.stop();
    throw error;
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No HTTP address");
  origin = publicOrigin ?? "http://127.0.0.1:" + address.port;
  authority = new URL(origin).host;
  const unsubscribe = auth?.onDisabled?.((id) => {
    for (const stream of streams.keys()) valid(stream);
    host.disable(id);
  });
  const expiry = accounts
    ? setInterval(() => {
        for (const stream of streams.keys()) valid(stream);
      }, 1000)
    : undefined;
  expiry?.unref();
  return {
    url: accounts ? origin + "/" : origin + "/#" + token,
    pauseIfIdle() {
      if (paused || writes || !host.idle()) return;
      const resume = host.suspendSchedules();
      paused = true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        paused = false;
        resume();
      };
    },
    async close() {
      clearInterval(expiry);
      unsubscribe?.();
      const stopped = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      server.closeAllConnections();
      await Promise.all([stopped, host.stop()]);
    },
  };
}
