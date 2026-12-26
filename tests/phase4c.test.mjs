import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { invokeTool, tryInvokeTool, run } from "@hagent/core";
import {
  webSearch,
  exa,
  brave,
  tavily,
  SearchError,
} from "@hagent/tool-web-search";
import { weather, weatherApi } from "@hagent/tool-weather";
import { extractHtml, webFetch } from "@hagent/tool-web-fetch";
import { createFallback, retryAfter } from "@hagent/fallback";
import { createCache } from "@hagent/cache";
import { createBudget } from "@hagent/accounting";

const url = "https://example.org/news";
const row = { url, title: "Item" };
const apiKey = "not-a-real-key";
for (const factory of [brave, tavily, exa])
  test("search request and normalized result: " + factory.name, async () => {
    let received;
    const service = factory({
      apiKey,
      parameters: { country: "JP" },
      fetch: async (u, init) => {
        received = { u: new URL(u), ...init };
        return Response.json({
          results: [{ ...row, content: "snippet", highlights: ["snippet"] }],
          web: { results: [{ ...row, description: "snippet" }] },
        });
      },
    });
    const result = await invokeTool(webSearch(service), {
      query: "天気 & news",
      limit: 2,
    });
    assert.deepEqual(result, {
      source: service.id,
      results: [{ ...row, snippet: "snippet" }],
    });
    assert.equal(received.redirect, "error");
    assert.ok(received.signal);
    if (factory === brave) {
      assert.equal(
        received.u.origin + received.u.pathname,
        "https://api.search.brave.com/res/v1/web/search",
      );
      assert.equal(received.u.searchParams.get("q"), "天気 & news");
      assert.equal(received.u.searchParams.get("count"), "2");
      assert.equal(received.headers["X-Subscription-Token"], apiKey);
    } else {
      const data = JSON.parse(received.body);
      assert.equal(received.method, "POST");
      assert.equal(data.query, "天気 & news");
      assert.equal(data.country, "JP");
      if (factory === exa) {
        assert.equal(received.headers["x-api-key"], apiKey);
        assert.equal(data.numResults, 2);
        assert.equal(data.contents.highlights, true);
      } else {
        assert.equal(received.headers.Authorization, "Bearer " + apiKey);
        assert.equal(data.max_results, 2);
      }
    }
  });
test("one Agent tool switches services, preserves usage and honors cache mode", async () => {
  let misses = 0;
  const services = [
    tavily({
      apiKey,
      fetch: async () =>
        new Response("private", {
          status: 429,
          headers: { "retry-after": "60" },
        }),
    }),
    exa({ apiKey, fetch: async () => Response.json({ results: [row] }) }),
  ];
  const budget = createBudget(
    services.map(({ id }) => ({
      key: id,
      limit: 5,
      mode: "reserve",
      unit: "requests",
    })),
  );
  const fallback = createFallback(
    services.map((s) => ({
      id: s.id,
      async run(input, signal) {
        const h = budget.reserve({ [s.id]: 1 });
        assert.ok(h.ok);
        try {
          return await s.run(input, signal);
        } finally {
          budget.settle(h.id, { [s.id]: 1 });
        }
      },
    })),
    {
      decide: (e) => ({
        next: e instanceof SearchError && e.status === 429,
        reason: "rate",
        unavailableUntil: retryAfter(e.retryAfter),
      }),
    },
  );
  const cache = createCache({ ttlMs: 5000 });
  const tool = webSearch({
    run: (input, signal) =>
      cache.loadTool(
        tool,
        {
          scope: "public",
          key: input.query,
          mode: input.mode,
          authorize: () => true,
        },
        () => {
          misses++;
          return fallback.run(input, signal);
        },
      ),
  });
  for (const mode of ["default", "default", "refresh"]) {
    const result = await run("query", {
      model: "test",
      tools: [tool],
      maxTurns: 2,
      provider: {
        capabilities: { tools: true, streaming: false },
        async generate({ messages, tools }) {
          assert.deepEqual(
            tools.map((t) => t.name),
            ["web_search"],
          );
          return messages.length === 1
            ? {
                text: "",
                calls: [
                  {
                    id: "1",
                    name: "web_search",
                    args: { query: "news", mode },
                  },
                ],
              }
            : { text: messages.at(-1).text };
        },
      },
    });
    assert.equal(JSON.parse(result.text).source, "exa");
  }
  assert.equal(misses, 2);
  assert.deepEqual(
    budget.balances().map((b) => b.used),
    [1, 2],
  );
});
test("weather query, Celsius and daily precipitation are available to programs", async () => {
  let request;
  const w = weather(
    weatherApi({
      apiKey,
      language: "ja",
      fetch: async (url) => {
        request = new URL(url);
        return Response.json({
          location: { name: "横浜", country: "Japan", localtime: "12:00" },
          current: { temp_c: 17, humidity: 70, condition: { text: "曇り" } },
          forecast: {
            forecastday: [
              {
                date: "2026-12-16",
                day: {
                  mintemp_c: 7,
                  maxtemp_c: 18,
                  daily_chance_of_rain: 60,
                  condition: { text: "雨" },
                },
              },
            ],
          },
        });
      },
    }),
  );
  const result = await invokeTool(w, { location: "横浜", days: 1 });
  assert.equal(
    request.origin + request.pathname,
    "https://api.weatherapi.com/v1/forecast.json",
  );
  assert.deepEqual(Object.fromEntries(request.searchParams), {
    q: "横浜",
    days: "1",
    lang: "ja",
    key: apiKey,
  });
  assert.equal(result.forecast[0].chanceOfRain, 60);
  assert.equal(result.temperature, 17);
  assert.equal(
    (await tryInvokeTool(w, { location: "x", days: 15 })).error.code,
    "INVALID_ARGUMENTS",
  );
});
test("upstream errors expose no key, URL or response body", async () => {
  for (const fetch of [
    async () => {
      throw Error(apiKey);
    },
    async () => new Response(apiKey, { status: 403 }),
    async () => Response.json({ private: apiKey }),
  ]) {
    for (const [tool, args] of [
      [webSearch(tavily({ apiKey, fetch })), { query: "test" }],
      [weather(weatherApi({ apiKey, fetch })), { location: "test" }],
    ]) {
      const result = await tryInvokeTool(tool, args);
      assert.equal(result.ok, false);
      assert.ok(!JSON.stringify(result).includes(apiKey));
    }
  }
});
const response = (body, type = "text/html", statusCode = 200, headers = {}) =>
  Object.assign(Readable.from([Buffer.from(body)]), {
    statusCode,
    headers: { "content-type": type, ...headers },
  });
const page = (request, options = {}) =>
  webFetch({
    allow: () => true,
    transport: { resolve: async () => ["8.8.8.8"], request },
    ...options,
  });
test("stable page IDs, line context, fresh snapshots, expiry and permission recheck", async () => {
  let n = 0,
    allowed = true,
    now = 0;
  const tool = page(
    async (u, addr) => {
      assert.equal(addr, "8.8.8.8");
      return response("first\nsecond " + ++n + "\nthird\nlast", "text/plain");
    },
    { allow: () => allowed, now: () => now, ttlMs: 100 },
  );
  const first = await invokeTool(tool, { url });
  assert.equal((await invokeTool(tool, { url })).pageId, first.pageId);
  const next = await invokeTool(tool, { url, mode: "refresh" });
  assert.notEqual(first.pageId, next.pageId);
  assert.equal(
    (
      await invokeTool(tool, {
        pageId: first.pageId,
        find: "SECOND",
        contextLines: 1,
      })
    ).content,
    "1 first\n2 second 1\n3 third",
  );
  assert.equal(
    (await invokeTool(tool, { url, startLine: 2, endLine: 2 })).content,
    "2 second 2",
  );
  assert.equal(
    (await invokeTool(tool, { url, mode: "no-store" })).pageId,
    undefined,
  );
  assert.equal(n, 3);
  allowed = false;
  assert.equal(
    (await tryInvokeTool(tool, { pageId: first.pageId })).error.code,
    "DENIED",
  );
  allowed = true;
  now = 100;
  assert.equal(
    (await tryInvokeTool(tool, { pageId: next.pageId })).error.code,
    "MISSING_PAGE",
  );
});
test("standalone extraction shares URL handling, article selection and metadata", () => {
  const html = `<title>A &amp; B</title><meta property="article:published_time" content="2026-01-01">
    <nav>outside</nav><article><header>skip</header><p>One</p><p hidden>private</p><a href="doc">Two</a></article>`;
  const article = extractHtml(html, url, { format: "text", excludeTags: ["header"] });
  assert.deepEqual(article, {
    title: "A & B", publishedAt: "2026-01-01", content: "One\nTwo",
  });
  assert.match(extractHtml(html, url).content, /https:\/\/example.org\/doc/);
  assert.equal(extractHtml('<time itemprop="datePublished" datetime="yesterday">', url).publishedAt, "yesterday");
  assert.equal(extractHtml("<p>one</p><p>two</p>", url, {
    format: "text", lineBreakTags: [],
  }).content, "onetwo");
  assert.throws(() => extractHtml(html, url, { excludeTags: ["p,li"] }), TypeError);
});

test("HTML extraction, resolved links, custom output and raw source", async () => {
  const html =
    '<html><body><nav>menu</nav><main><h1>Title</h1><script>secret()</script><a href="/detail">more</a></main></body></html>';
  const tool = page(async () => response(html));
  const { content } = await invokeTool(tool, { url });
  assert.ok(
    content.includes("# Title") &&
      content.includes("https://example.org/detail"),
  );
  assert.doesNotMatch(content, /menu|secret/);
  assert.match(
    (await invokeTool(tool, { url, format: "text", mainContentOnly: false }))
      .content,
    /menu/,
  );
  assert.match(
    (await invokeTool(tool, { url, format: "raw" })).content,
    /secret/,
  );
  assert.equal(
    (
      await invokeTool(
        page(async () => response(html), { extract: () => "custom" }),
        { url },
      )
    ).content,
    "1 custom",
  );
});
test("reject nonpublic targets, mixed DNS, redirects and nonstandard schemes before connecting", async () => {
  let requests = 0;
  const tool = page(async () => {
    requests++;
    return response("", "text/plain", 302, { location: "http://127.0.0.1/" });
  });
  for (const target of [
    "http://localhost:9000/",
    "http://127.0.0.1",
    "http://[::1]",
    "http://[::ffff:7f00:1]",
    "http://169.254.169.254",
    "file:///x",
    "https://u:p@example.org",
  ]) {
    assert.equal((await tryInvokeTool(tool, { url: target })).ok, false);
  }
  assert.equal(requests, 0);
  assert.equal((await tryInvokeTool(tool, { url })).error.code, "DENIED");
  assert.equal(requests, 1);
  const mixed = page(null, {
    transport: {
      resolve: async () => ["8.8.8.8", "10.0.0.1"],
      request: assert.fail,
    },
  });
  assert.equal((await tryInvokeTool(mixed, { url })).error.code, "DENIED");
});
test("redirect count, media and byte limits", async () => {
  for (const [make, code] of [
    [
      () => response("", "text/html", 302, { location: "/again" }),
      "REDIRECT_LIMIT",
    ],
    [() => response("pdf", "application/pdf"), "UNSUPPORTED"],
    [() => response("x".repeat(1048577)), "TOO_LARGE"],
  ]) {
    assert.equal((await tryInvokeTool(page(make), { url })).error.code, code);
  }
});

import { webTools } from "../examples/web-tools.mjs";
test("host example grants only returned page URLs and rechecks current scope", async () => {
  let allowed = true;
  const budget = createBudget([
    { key: "brave", unit: "requests", limit: 1, mode: "reserve" },
  ]);
  const [search, pages] = webTools({
    scope: "user",
    authorize: () => allowed,
    budget,
    services: [
      brave({
        apiKey,
        fetch: async () => Response.json({ web: { results: [row] } }),
      }),
    ],
    transport: {
      resolve: async () => ["8.8.8.8"],
      request: async () => response("hello", "text/plain"),
    },
  });
  assert.equal((await tryInvokeTool(pages, { url })).error.code, "DENIED");
  await invokeTool(search, { query: "news" });
  await invokeTool(search, { query: "news" });
  assert.equal(budget.balances()[0].used, 1);
  const { pageId } = await invokeTool(pages, { url });
  allowed = false;
  assert.equal((await tryInvokeTool(pages, { pageId })).error.code, "DENIED");
  assert.equal((await tryInvokeTool(search, { query: "news" })).ok, false);
});

test("a late page cannot replace a newer refresh but keeps its own ID", async () => {
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  let calls = 0;
  const tool = page(async () => {
    if (++calls === 1) {
      started.resolve();
      await finish.promise;
      return response("old", "text/plain");
    }
    return response("fresh", "text/plain");
  });
  const url = "https://example.com/";
  const first = invokeTool(tool, { url });
  await started.promise;
  const fresh = await invokeTool(tool, { url, mode: "refresh" });
  finish.resolve();
  const old = await first;
  assert.match(old.content, /old/);
  assert.match(fresh.content, /fresh/);
  assert.deepEqual(await invokeTool(tool, { pageId: old.pageId }), old);
  assert.deepEqual(await invokeTool(tool, { url }), fresh);
  assert.equal(calls, 2);
});

test("failed refresh does not replace a valid snapshot", async () => {
  let calls = 0;
  const tool = page(async () => response(String(++calls), "text/plain"));
  const url = "https://example.org/";
  const first = await invokeTool(tool, { url });
  await assert.rejects(
    invokeTool(tool, { url, mode: "refresh", startLine: 2 }),
  );
  assert.deepEqual(await invokeTool(tool, { url }), first);
});
