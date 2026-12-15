import { describeImage, type ImageInput } from "@hargeness/core";
import { createServer, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { tasks, type WebOptions } from "./tasks.js";
export type {
  Conversation,
  TaskContext,
  WebOptions,
  WebStore,
} from "./tasks.js";

export interface WebHost {
  /** Secret launch link for one trusted operator. */
  url: string;
  close(): Promise<void>;
}

export async function serveWeb(options: WebOptions): Promise<WebHost> {
  function page(file: string, type: string) {
    return {
      type,
      data: readFileSync(new URL("../public/" + file, import.meta.url)),
    };
  }
  const pages = new Map([
    ["/", page("index.html", "text/html")],
    ["/app.js", page("app.js", "text/javascript")],
    ["/app.css", page("app.css", "text/css")],
  ]);
  const token = randomBytes(32).toString("hex");
  const streams = new Set<ServerResponse>();
  const waiting = new Set<ServerResponse>();
  const host = tasks(options, (event) => {
    if (!streams.size) return;
    const line = JSON.stringify(event) + "\n";
    for (const res of streams) {
      // A slow reader can rejoin from a fresh snapshot.
      if (res.writableNeedDrain) {
        if (!waiting.has(res)) {
          waiting.add(res);
          res.once("drain", () => {
            waiting.delete(res);
            res.write(JSON.stringify(host.snapshot()) + "\n");
          });
        }
      } else res.write(line);
    }
  });
  let authority = "";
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
      (req.headers.origin !== undefined &&
        req.headers.origin !== "http://" + authority)
    )
      return end(403);
    const path = req.url ?? "";
    const page = pages.get(path);
    if (req.method === "GET" && page) {
      res.writeHead(200, { "Content-Type": page.type + "; charset=utf-8" });
      res.end(page.data);
      return;
    }
    if (req.headers.authorization !== "Bearer " + token) return end(401);
    try {
      if (req.method === "GET" && path === "/events") {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.write(JSON.stringify(host.snapshot()) + "\n");
        streams.add(res);
        res.once("close", () => {
          streams.delete(res);
          waiting.delete(res);
        });
        return;
      }
      const file = /^\/files\/([\w-]+)\/([\w-]+)\/([\w-]+)$/.exec(path);
      if (req.method === "GET" && file) {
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
        !["/tasks", "/cancel", "/forget"].includes(path)
      )
        return end(404);
      if (req.headers["content-type"] !== "application/json") return end(415);
      let input = "";
      for await (const chunk of req.setEncoding("utf8")) {
        input += chunk;
        if (input.length > 12 * 1024 * 1024) return end(413);
      }
      let body;
      try {
        body = JSON.parse(input);
      } catch {
        return end(400);
      }
      if (!body || typeof body !== "object" || Array.isArray(body))
        return end(400);
      const { conversationId, taskId, prompt } = body;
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
      );
      if (!result) return end(404);
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (error) {
      if (!res.headersSent) end(500);
      else res.destroy();
      options.onError?.(error);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No HTTP address");
  authority = "127.0.0.1:" + address.port;
  return {
    url: "http://" + authority + "/#" + token,
    async close() {
      const stopped = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      server.closeAllConnections();
      await Promise.all([stopped, host.stop()]);
    },
  };
}
