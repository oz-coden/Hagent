// Executed from a temporary consumer directory with only the declared dependencies.
import assert from "node:assert/strict";
const name = process.argv[2];
const api = await import("@hagent/" + name);
switch (name) {
  case "config": {
    const c = api.config({
      schema: { version: 1, fields: {} },
      history: 0,
      authorize: () => true,
    });
    assert.deepEqual(c.resolve("host", []), {});
    break;
  }
  case "moderation": {
    const { run } = await import("@hagent/core");
    const provider = api.moderateText(
      {
        capabilities: { streaming: false, tools: false },
        generate: async () => ({ text: "answer" }),
      },
      {
        classify: async (_, { stage }) => ({
          flagged: stage === "output",
          categories: {},
          scores: {},
        }),
      },
    );
    const result = await run("question", { provider, model: "local" });
    assert.ok(result.error instanceof api.ModerationError);
    assert.equal(result.error.reason, "block");
    assert.equal(result.text, "");
    break;
  }
  case "model-registry": {
    const r = api.modelRegistry({ models: () => [], allow: () => false });
    assert.deepEqual(r.choices(null), []);
    break;
  }
  case "create": {
    const app = api.starter({ interface: "web", provider: "openai" });
    assert.match(app.app, /serveWeb/);
    assert.ok(app.dependencies["@hagent/provider-openai"]);
    assert.ok(!app.dependencies["@hagent/tool-shell"]);
    break;
  }
  case "delivery": {
    const q = api.delivery({
      authorize: () => true,
      adapters: { out: { send: () => ({ status: "accepted" }) } },
    });
    q.enqueue({
      id: "job",
      at: 0,
      owner: "test",
      contentId: "ref",
      destinations: [{ target: "test", adapter: "out" }],
    });
    await q.dispatch();
    assert.equal(q.inspect("job").success, true);
    break;
  }
  case "limits": {
    const limiter = api.limits({ rules: { task: { concurrent: 1 } } });
    assert.equal(await limiter.run({ keys: ["task"] }, () => 1), 1);
    assert.equal((await limiter.inspect()).running.length, 0);
    break;
  }
  case "tool-control": {
    const { invokeTool } = await import("@hagent/core");
    const options = api.toolControl({
      namespace: "test",
      defaults: { deduplicate: "arguments" },
    });
    const tool = {
      name: "read",
      description: "read",
      parameters: { type: "object" },
      execute: () => 1,
    };
    assert.equal(await invokeTool(tool, {}, options), 1);
    await assert.rejects(
      invokeTool(tool, {}, options),
      (e) => e.failure.code === "DUPLICATE",
    );
    break;
  }
  case "identity": {
    const a = api.identity({ pepper: new Uint8Array(32) });
    assert.equal(a.session(a.exchange(a.localLink())).id, a.single.id);
    break;
  }
  case "scope":
    assert.deepEqual(api.scopes([{ id: "root" }]).ancestors("root"), ["root"]);
    break;
  case "instructions": {
    const notes = api.instructions("test");
    notes.add("ok");
    assert.equal(api.compose({ personal: notes.list() }), "ok");
    break;
  }
  case "core":
    assert.equal(
      await api.invokeTool(
        { name: "echo", description: "", parameters: {}, execute: () => 5 },
        {},
      ),
      5,
    );
    break;
  case "provider-http":
    assert.equal(
      api.chat({ apiKey: "stub" }, "https://example.org").capabilities.tools,
      true,
    );
    break;
  case "provider-gemini":
  case "provider-openai":
  case "provider-openrouter":
    assert.equal(
      api[name.slice("provider-".length)]({ apiKey: "stub" }).capabilities
        .streaming,
      true,
    );
    break;
  case "skills":
    assert.equal(
      await api
        .skillTool([
          { name: "demo", description: "demo", read: async () => "text" },
        ])
        .execute({ name: "demo" }, { signal: new AbortController().signal }),
      "text",
    );
    break;
  case "tool-files": {
    const tools = await api.fileTools({ root: "." });
    assert.deepEqual(tools.map((tool) => tool.name), api.readOperations);
    break;
  }
  case "mcp-client":
    await assert.rejects(
      api.connectMcp({ transport: { type: "http", url: "file:///example" } }),
      /HTTPS/,
    );
    break;
  case "tool-shell":
    assert.equal(api.shell().name, "shell");
    break;
  case "sandbox-quickjs": {
    assert.equal(api.workerModules().length, 3);
    assert.equal(api.validateRequest({ code: "42" }, api.defaults).code, "42");
    break;
  }
  case "sandbox-manager": {
    const service = api.manager();
    await service.close();
    break;
  }
  case "sandbox": {
    const host = api.programs({
      execute: async ({ code }) => ({ value: code, logs: [] }),
    });
    host.register("test", "ok");
    assert.equal((await host.run({ id: "test" })).value, "ok");
    break;
  }
  case "tool-web-search":
    assert.equal(api.webSearch(api.exa({ apiKey: "test" })).name, "web_search");
    break;
  case "tool-weather":
    assert.equal(
      api.weather(api.weatherApi({ apiKey: "test" })).name,
      "get_weather",
    );
    break;
  case "tool-web-fetch":
    assert.equal(api.webFetch({ allow: () => false }).name, "get_web_page");
    break;
  case "metrics": {
    const stats = api.createMetrics();
    stats.record({ kind: "tool", name: "echo", status: "completed" });
    assert.equal(stats.totals("tool").count, 1);
    break;
  }
  case "cache": {
    const cache = api.createCache({ ttlMs: 5000 });
    const request = { scope: "local", key: "test" };
    await cache.load(request, () => 7);
    assert.equal(await cache.load(request, assert.fail), 7);
    break;
  }
  case "fallback":
    assert.equal(
      await api.createFallback([{ id: "one", run: (x) => x }]).run(3),
      3,
    );
    break;
  case "interface-cli":
    assert.equal(typeof api.session, "function");
    break;
  case "interface-discord":
    assert.equal(typeof api.createDiscordInterface, "function");
    break;
  case "turns":
    assert.equal(api.turn("hi", { maxResumes: 1 }).resumes, 0);
    break;
  case "scheduler":
    await api.scheduler().stop();
    break;
  case "interface-web": {
    const host = await api.serveWeb({ agent: () => assert.fail() });
    try {
      for (const path of ["/", "/app.css", "/app.js"]) {
        const response = await fetch(new URL(path, host.url));
        assert.equal(response.status, 200);
        assert.ok((await response.text()).length);
      }
    } finally {
      await host.close();
    }
    break;
  }
  case "memory": {
    const notes = api.memory({ scope: "a" });
    notes.save("abc");
    assert.equal(notes.search("a").length, 1);
    break;
  }
  case "accounting": {
    const ledger = api.accounting();
    ledger.finish(ledger.begin("tool", []), "completed", { cost: 0 });
    assert.equal(ledger.totals().cost, 0);
    break;
  }
  case "storage-sqlite": {
    const db = api.sqlite(":memory:");
    db.table("example").set("id", 42);
    assert.equal(db.table("example").get("id"), 42);
    db.close();
    break;
  }
  default:
    assert.fail(name);
}
