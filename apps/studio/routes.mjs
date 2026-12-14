import { openAI } from "@hargeness/provider-openai";
import { openRouter } from "@hargeness/provider-openrouter";
import { webTools } from "@hargeness/tool-web";

function validate(ok) {
  if (!ok) throw Error("Invalid service configuration");
}
const id = (x) => typeof x === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(x);
export function routes(config, keys, synthetic) {
  const map = new Map(),
    rates = [],
    models = [];
  for (const m of config.models) {
    validate(
      id(m.id) &&
        !map.has(m.id) &&
        typeof m.model === "string" &&
        m.model.trim(),
    );
    const local = m.api === "demo",
      router = m.api === "openrouter";
    const continuationMs = config.runSeconds * 1000;
    let provider;
    if (local) provider = synthetic;
    else if (router) {
      validate(config.exportToOpenRouter === true && keys.routerKey?.trim());
      provider = openRouter({
        apiKey: keys.routerKey,
        id: "openrouter." + m.id,
        models: [m.model],
        only: m.only,
        ignore: m.ignore,
        priceCaps: m.priceCaps,
        continuationMs,
      });
    } else {
      validate(
        ["chat", "responses"].includes(m.api) &&
          config.exportToOpenAI === true &&
          keys.credentials?.trim(),
      );
      provider = openAI({
        apiKey: keys.credentials,
        api: m.api,
        continuationMs,
      });
    }
    const f = provider.features(m.model);
    validate(f.inputs.includes("text") && f.tools && f.stream);
    map.set(m.id, {
      provider,
      model: m.model,
      retention: local ? [] : ["no-store"],
    });
    rates.push({
      provider: provider.id,
      model: m.model,
      inputPerK: m.inputPerK,
      outputPerK: m.outputPerK,
      requestMicros: m.requestMicros ?? 0,
      ...(router && { settlement: "reported", service: "openrouter" }),
    });
    models.push({
      id: m.id,
      model: m.model,
      api: m.api,
      inputPerK: m.inputPerK,
      outputPerK: m.outputPerK,
      requestMicros: m.requestMicros ?? 0,
      fallback: m.fallback ?? [],
    });
  }
  validate(map.size);
  for (const m of models) {
    const ids = m.fallback;
    validate(
      Array.isArray(ids) && new Set([m.id, ...ids]).size === ids.length + 1,
    );
    const route = map.get(m.id);
    route.fallback = ids.map((x) => {
      const target = map.get(x);
      validate(target && target.retention.length === route.retention.length);
      return { provider: target.provider, model: target.model };
    });
  }
  return { map, models, rates };
}
export function web(config, keys) {
  if (config.web === undefined) return [];
  const {
    search = false,
    pages = false,
    weather = false,
    domains = [],
    direct = [],
  } = config.web;
  validate(
    config.exportToWeb === true &&
      [search, pages, weather].every((x) => typeof x === "boolean") &&
      (search || pages || weather),
  );
  validate(!search || keys.searchKey?.trim());
  validate(!weather || keys.weatherKey?.trim());
  validate(
    Array.isArray(domains) &&
      domains.every((x) => typeof x === "string" && /^[a-z0-9.-]+$/.test(x)) &&
      Array.isArray(direct) &&
      direct.every((x) => new URL(x).href === x),
  );
  const tools = webTools({
    pages,
    searchKey: search ? keys.searchKey : undefined,
    weatherKey: weather ? keys.weatherKey : undefined,
    allowed: async (url) =>
      !domains.length || domains.includes(new URL(url).hostname),
    direct: async (url) => direct.includes(url),
    transport: keys.webTransport,
  });
  validate(
    tools.every((t) => config.services?.some((x) => x.service === t.service)),
  );
  return tools;
}
