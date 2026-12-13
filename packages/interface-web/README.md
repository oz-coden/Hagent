# @hargeness/interface-web

Create a server with `webInterface({ origin, authenticate, allowed })`, then call `await server.start({ mode: 'preview', session, agent })`. Close the server before closing the agent. Use a fixed origin such as `http://127.0.0.1:8787`.

The host authenticates a fresh short-lived bearer token and authorizes each operation. Use a different secret from any API key. Never include tokens in URLs. Access remote hosts through a protected loopback tunnel. The browser holds the token in memory.

The server associates each stored exchange with its intent. Before reuse, it checks the current view permission for all retained exchanges and discards the context if any check fails. Core rechecks permission on each model attempt and stops the run if access changes.

The preview requests pure tools only. Its approval UI is for synthetic demonstrations. No file access, process execution or durable history is provided.

For a single-owner development session use `server.start({ mode: 'development', session, agent, lookup, recent, patch, report })`. Provide the authenticated store methods and an agent with durable admission. Bind interactive approvals to `server.approve`. The development interface permits the host's registered tools and offers patch retrieval for completed runs. Do not expose it outside loopback.

In development mode the live session exposes a final status and patch only after the agent settles. History, details and downloads use the same decision. A conflicting stored run ID, status or error code makes the result temporarily unavailable (HTTP 503). Check the persisted history after recovery before submitting new work.
