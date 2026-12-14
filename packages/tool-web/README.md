# @hargeness/tool-web

Independent Node.js ESM effect tools for Hargeness. A trusted host supplies `webTools({ allowed, direct, pages, searchKey, weatherKey })`, an operation journal, an authorization policy and an External budget port. No key is read at import time.

- `web_search` uses a Tavily key and returns up to five validated results.
- `web_fetch` accepts a previously returned URL in this run or a URL explicitly granted by the async direct callback. Set pages to false to omit it.
- `weather` uses an OpenWeather key and coordinates.

The async allowed callback must approve every search result and page URL. Use a restrictive hostname policy. Instantiate tools per run and treat all results as untrusted data. The default HTTPS transport validates DNS answers, pins the peer and rejects redirects. A custom transport is a trusted testing boundary with access to credentials. Configure the corresponding service IDs and budgets before use. Requests can reveal queries, coordinates or URL parameters and incur charges. See the [integration guide](https://github.com/oz-coden/Hargeness/blob/main/docs/services.md).
