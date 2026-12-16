import { createBudget } from "@hargeness/accounting";
import { createFallback } from "@hargeness/fallback";
import { createCache } from "@hargeness/cache";

const budget = createBudget(
  ["primary", "backup"].map((key) => ({
    key,
    unit: "requests",
    limit: 1,
    mode: "reserve",
    period: "month",
  })),
);
class QuotaExceeded extends Error {}
const lookup = createFallback(
  ["primary", "backup"].map((id) => ({
    id,
    run(query) {
      const hold = budget.reserve({ [id]: 1 });
      if (!hold.ok) throw new QuotaExceeded();
      const result = { query, source: id };
      budget.settle(hold.id, { [id]: 1 });
      return result;
    },
  })),
  {
    decide: (error) =>
      error instanceof QuotaExceeded
        ? { next: true, reason: "quota" }
        : { next: false, reason: "unavailable" },
  },
);
const cache = createCache({ ttlMs: 60000 });
const tool = { name: "web_search", cacheable: true };
for (const mode of ["default", "default", "refresh"]) {
  const query = "Yokohama";
  const result = await cache.loadTool(
    tool,
    { scope: "public", key: query, mode, authorize: () => true },
    () => lookup.run(query),
  );
  console.log(mode, result.source);
}
