import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import {
  openProject,
  checkState,
  RequestError,
  requireThat,
} from "./service.mjs";

export async function studio({
  projects,
  state,
  token,
  origin,
  credentials,
  routerKey,
  searchKey,
  weatherKey,
  webTransport,
  synthetic,
}) {
  requireThat(
    typeof token === "string" &&
      /^[\w-]{32,128}$/.test(token) &&
      ![credentials, routerKey, searchKey, weatherKey].includes(token),
  );
  const url = new URL(origin);
  requireThat(
    url.origin === origin &&
      url.hostname === "127.0.0.1" &&
      url.protocol === "http:" &&
      url.port,
  );
  checkState(state);
  const assets = new Map(
    ["index.html", "app.js", "style.css"].map((name, i) => [
      i ? "/" + name : "/",
      {
        type: ["text/html", "text/javascript", "text/css"][i],
        body: readFileSync(new URL("./public/" + name, import.meta.url)),
      },
    ]),
  );
  const hosts = new Map();
  let closing = false;
  async function route(req, res) {
    requireThat(!closing && req.headers.host === url.host, 403);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    const asset = assets.get(req.url);
    if (asset && req.method === "GET") {
      res.setHeader("Content-Type", asset.type + "; charset=utf-8");
      res.end(asset.body);
      return;
    }
    requireThat(
      req.method === "POST" &&
        req.url === "/api" &&
        req.headers.origin === origin &&
        req.headers["content-type"] === "application/json",
      403,
    );
    const auth = Buffer.from(req.headers.authorization ?? "");
    const secret = Buffer.from("Bearer " + token);
    requireThat(
      auth.length === secret.length && timingSafeEqual(auth, secret),
      401,
      "ログインキーを確認してください",
    );
    const parts = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      requireThat(bytes <= 100000, 413);
      parts.push(chunk);
    }
    let body;
    try {
      body = JSON.parse(
        new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(parts)),
      );
    } catch {
      throw new RequestError(400, "JSON が不正です");
    }
    requireThat(
      body && typeof body === "object" && !Array.isArray(body) && !closing,
    );
    const host = hosts.get(body.project);
    const action = body.action;
    let data;
    if (action === "projects") data = [...hosts.values()].map((h) => h.info);
    else {
      requireThat(host, 404);
      if (action === "memory") data = host.memory(body);
      else if (action === "snapshot") data = await host.snapshot(body);
      else if (action === "submit") data = await host.submit(body);
      else if (action === "cancel") data = host.cancel(body);
      else if (action === "detail" || action === "patch")
        data = await host.detail(body, action === "patch");
      else throw new RequestError(404, "不明な操作です");
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(data));
  }
  const server = createServer((req, res) => {
    route(req, res).catch((e) => {
      const known = e instanceof RequestError;
      res.writeHead(known ? e.status : 503, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          error: known
            ? e.message
            : "状態を確認できません。履歴を再取得してください。",
        }),
      );
    });
  });
  async function close() {
    if (closing) return;
    closing = true;
    if (server.listening)
      await new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      });
    await Promise.all([...hosts.values()].map((h) => h.close()));
  }
  try {
    requireThat(Array.isArray(projects) && projects.length);
    for (const p of projects) {
      requireThat(!hosts.has(p.id));
      hosts.set(
        p.id,
        await openProject(p, state, {
          credentials,
          routerKey,
          searchKey,
          weatherKey,
          webTransport,
          synthetic,
        }),
      );
    }
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(Number(url.port), url.hostname, resolve);
    });
    return { close };
  } catch (e) {
    await close();
    throw e;
  }
}
