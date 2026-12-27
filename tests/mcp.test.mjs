import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { connectMcp } from "@hagent/mcp-client";
import { tryInvokeTool, invokeTool, run } from "@hagent/core";
import { reply } from "./mcp-fixture.mjs";

const transport = {
  type: "stdio",
  command: process.execPath,
  args: [fileURLToPath(new URL("./mcp-fixture.mjs", import.meta.url))],
};
const selection = {
  namespace: "math",
  allow: [{ name: "math.add", as: "add", description: "Add one" }],
};
async function open(t, options = {}) {
  const session = await connectMcp({ transport, ...options });
  t.after(() => session.close());
  return session;
}
async function fails(tool, args, code, outcome = "not-executed") {
  const result = await tryInvokeTool(tool, args);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, code);
  assert.equal(result.error.outcome, outcome);
  assert.doesNotMatch(JSON.stringify(result), /secret|private/);
}
test("MCP stdio negotiates legacy, paginates, validates and binds only selected tools", async (t) => {
  const session = await open(t);
  const catalog = session.catalog();
  assert.equal(catalog.length, 6);
  catalog[0].inputSchema.type = "null";
  assert.equal(session.catalog()[0].inputSchema.type, "object");
  assert.deepEqual(session.tools({ namespace: "safe", allow: [] }), []);
  for (const allow of [
    ["missing"],
    ["math.add", "math_add"],
    ["math.add", "math.add"],
    ["unsupported"],
    [{ name: "fail", as: "bad alias" }],
  ])
    assert.throws(() => session.tools({ namespace: "a", allow }));
  let allowed = false,
    checks = 0;
  const [tool] = session.tools({
    ...selection,
    authorize({ name, args }) {
      assert.equal(name, "math.add");
      args.value = 99;
      checks++;
      return allowed;
    },
  });
  assert.equal(tool.name, "math__add");
  assert.equal(tool.description, "Add one");
  assert.equal(tool.cacheable, false);
  assert.equal(tool.sideEffect, "unknown");
  await fails(tool, { value: "x" }, "INVALID_ARGUMENTS");
  assert.equal(checks, 0);
  await fails(tool, { value: 0 }, "DENIED");
  allowed = true;
  assert.deepEqual(await invokeTool(tool, { value: 1 }), {
    text: ["2"],
    omitted: 1,
    structuredContent: { value: 2 },
  });
  allowed = false;
  await fails(tool, { value: 1 }, "DENIED");
  await Promise.all([session.close(), session.close()]);
  await fails(tool, { value: 0 }, "MCP_CLOSED");
  assert.throws(() => session.tools(selection), /closed/);
});
test("MCP bounds discovery and results, drops server error text and cancels pending calls", async (t) => {
  await assert.rejects(connectMcp({ transport, maxPages: 1 }), /discovery/);
  await assert.rejects(
    connectMcp({ transport, catalogBytes: 42 }),
    /discovery/,
  );
  const session = await open(t, { resultBytes: 400, protocol: "legacy" });
  const [error, big, hang] = session.tools({
    namespace: "demo",
    allow: ["fail", "big", "hang"],
  });
  await fails(error, { value: 1 }, "MCP_TOOL_ERROR", "unknown");
  await fails(big, { value: 1 }, "MCP_RESULT_LIMIT", "unknown");
  const controller = new AbortController();
  const pending = invokeTool(hang, { value: 1 }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  const [tool] = session.tools(selection);
  assert.deepEqual((await invokeTool(tool, { value: 2 })).text, ["3"]);
});
async function http(t, handler, onDelete) {
  const server = createServer(async (req, res) => {
    if (req.method === "DELETE" && onDelete) {
      onDelete(req.headers["mcp-session-id"]);
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    handler(JSON.parse(body), req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return {
    type: "http",
    url: "http://127.0.0.1:" + server.address().port + "/mcp",
  };
}
test("MCP Streamable HTTP performs a Core run on a modern server without disclosing metadata", async (t) => {
  const methods = [];
  const remote = await http(t, (msg, req, res) => {
    assert.equal(req.headers.authorization, "Bearer synthetic");
    methods.push(msg.method);
    const value = reply(msg, true);
    if (value?.result && msg.method !== "server/discover")
      Object.assign(value.result, {
        resultType: "complete",
        ...(msg.method === "tools/list" && { ttlMs: 0, cacheScope: "private" }),
      });
    if (!value) {
      res.writeHead(202).end();
      return;
    }
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(value));
  });
  const session = await open(t, {
    transport: { ...remote, headers: { Authorization: "Bearer synthetic" } },
  });
  const result = await run("compute", {
    model: "test",
    tools: session.tools(selection),
    provider: {
      capabilities: { streaming: false, tools: true },
      async generate({ messages, tools }) {
        assert.doesNotMatch(
          JSON.stringify({ messages, tools }),
          /private|YWJj|math_add/,
        );
        const last = messages.at(-1);
        return last.role === "tool"
          ? { text: JSON.parse(last.text).text[0] }
          : {
              text: "",
              calls: [{ id: "one", name: "math__add", args: { value: 20 } }],
            };
      },
    },
  });
  assert.equal(result.text, "21");
  assert.deepEqual(methods, [
    "server/discover",
    "tools/list",
    "tools/list",
    "tools/call",
  ]);
});
test("MCP disallows remote plaintext, embedded credentials, redirects and oversized HTTP responses", async (t) => {
  for (const url of [
    "http://example.org",
    "https://user:pwd@example.org",
    "file:///tmp/server",
    "https://example.org/#secret",
  ])
    await assert.rejects(
      connectMcp({ transport: { type: "http", url } }),
      /HTTPS/,
    );
  let redirected = false;
  const remote = await http(t, (_msg, req, res) => {
    if (req.url === "/other") redirected = true;
    res.writeHead(307, { location: "/other" }).end();
  });
  await assert.rejects(
    connectMcp({ transport: remote, protocol: "legacy" }),
    /discovery/,
  );
  assert.equal(redirected, false);
  const large = await http(t, (msg, req, res) =>
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(reply(msg))),
  );
  await assert.rejects(
    connectMcp({ transport: large, messageBytes: 12, protocol: "legacy" }),
    /discovery/,
  );
});

test("development CLI composes only requested extensions and cleans up after failure", async (t) => {
  const { withExtensions } = await import("../examples/extensions.mjs");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "hagent-mcp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, ".test.json");
  await writeFile(config, JSON.stringify({ transport, ...selection }));
  let bound;
  await assert.rejects(
    withExtensions({ "write-files": true }, [], undefined, assert.fail),
    /requires/,
  );
  await assert.rejects(
    withExtensions({ files: dir, mcp: [config] }, [], undefined, (tools) => {
      assert.deepEqual(
        tools.map((tool) => tool.name),
        ["list_files", "read_file", "search_files", "math__add"],
      );
      bound = tools.at(-1);
      throw Error("synthetic failure");
    }),
    /synthetic failure/,
  );
  await fails(bound, { value: 1 }, "MCP_CLOSED");
  await assert.rejects(
    withExtensions(
      { mcp: [config] },
      [{ name: "math__add" }],
      undefined,
      assert.fail,
    ),
    /Duplicate/,
  );
});

test(
  "MCP closes an active HTTP session and never replays a dispatched call",
  { timeout: 15000 },
  async (t) => {
    const ids = [],
      sent = Promise.withResolvers();
    let calls = 0;
    const remote = await http(
      t,
      (msg, req, res) => {
        if (msg.method === "tools/call") {
          calls++;
          sent.resolve();
          return;
        }
        if (msg.method === "initialize")
          res.setHeader("Mcp-Session-Id", "synthetic-session");
        const value = reply(msg);
        if (!value) {
          res.writeHead(202).end();
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(value));
      },
      (id) => ids.push(id),
    );
    const controller = new AbortController();
    const session = await open(t, {
      transport: remote,
      protocol: "legacy",
      signal: controller.signal,
    });
    const [tool] = session.tools(selection);
    const pending = tryInvokeTool(tool, { value: 3 });
    await sent.promise;
    controller.abort();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.error.outcome, "unknown");
    await session.close();
    assert.deepEqual(ids, ["synthetic-session"]);
    assert.equal(calls, 1);
    await fails(tool, { value: 1 }, "MCP_CLOSED");
  },
);
