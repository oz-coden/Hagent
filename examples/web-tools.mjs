// Create one instance per permission scope. Budgets may be shared across scopes.
import { webSearch, SearchError } from "@hargeness/tool-web-search";
import { webFetch } from "@hargeness/tool-web-fetch";
import { createCache } from "@hargeness/cache";
import { createFallback, retryAfter } from "@hargeness/fallback";

class QuotaExceeded extends Error {}
export function webTools({
  services,
  budget,
  authorize,
  scope,
  allowedUrls = [],
  transport,
}) {
  const cache = createCache({ ttlMs: 60000 });
  const permitted = new Set(
    allowedUrls.map((value) => {
      const url = new URL(value);
      url.hash = "";
      return url.href;
    }),
  );
  const fallback = createFallback(
    services.map((service) => ({
      id: service.id,
      async run(input, signal) {
        signal.throwIfAborted();
        const unit = { [service.id]: 1 };
        const hold = budget.reserve(unit);
        if (!hold.ok) throw new QuotaExceeded();
        // Count outbound attempts, including failed HTTP requests, not provider billing units.
        try {
          return await service.run(input, signal);
        } finally {
          budget.settle(hold.id, unit);
        }
      },
    })),
    {
      decide(error) {
        if (error instanceof QuotaExceeded)
          return { next: true, reason: "quota" };
        if (error instanceof SearchError && error.status === 429)
          return {
            next: true,
            reason: "rate",
            unavailableUntil: retryAfter(error.retryAfter),
          };
        throw error;
      },
    },
  );
  const search = webSearch({
    async run(input, signal) {
      const key = JSON.stringify([input.query, input.limit ?? 5]);
      const result = await cache.loadTool(
        search,
        { scope, key, mode: input.mode, authorize },
        () => fallback.run(input, signal),
      );
      signal.throwIfAborted();
      for (const row of result.results) {
        const url = new URL(row.url);
        url.hash = "";
        permitted.add(url.href);
      }
      return result;
    },
  });
  const pages = webFetch({
    transport,
    allow: async (url) => permitted.has(url) && (await authorize()) === true,
  });
  return [search, pages];
}
