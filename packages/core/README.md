# hargeness

ESM runtime for a host-supplied Provider. Import the public types and factories from the package root.

```ts
import { createAgent, type Provider } from 'hargeness'

export async function ask(provider: Provider, model: string, input: string) {
  const agent = createAgent({ provider, model })
  try {
    const handle = agent.run({ input })
    return await handle.result
  } finally {
    await agent.close()
  }
}
```

Use `createRuntime().agent(definition)` when several agents share concurrency and rate limits. Close the runtime from its owner. Inspect `agent.issues` for excluded tools. Anonymous requests have access only to pure tools. Set `pureOnly: true` for a restricted authenticated request. A pending outcome requires reconciliation. Never automatically replay it.

A tool that outlives its timeout stops further tool starts in the same run.

The host supplies trusted implementations and access checks. In-process JavaScript is fully trusted. Avoid placing secrets in requests, identifiers or callbacks that render text.

## Authorizing conversation history

If you omit `authorizeHistory`, the host is responsible for checking that the supplied history may be sent. Core uses that history without rechecking access.

If access can change during a run, pass an async `authorizeHistory` callback with the history. For nonempty history, Core calls it before each model attempt, including after a tool call. Only an explicit `true` allows the attempt to proceed. If the callback returns `false` or throws, Core stops the run before sending that request.

## Terminal records

An append-only `RecordSink` receives each event through `append`. To archive results, provide `RecordSink.terminal` with both methods below. This replaces the former `finalize` callback. Core never sends the same terminal event through both interfaces.

- `commit(event, result, owner, signal)` must persist the terminal event and the answer or error code atomically with any artifacts. Check the signal immediately before committing. A resolved promise acknowledges the commit.
- On rejection or expiry of the five-second wait, Core aborts the signal and invokes `reconcile(event, result, owner)` synchronously. Return `"committed"` only with evidence of that exact commit. Otherwise prevent a later commit, expose the run as pending and return `"pending"`. Keep this decision local and bounded. Do not wait for the original promise.

Core publishes one terminal notification and resolves the handle with the same outcome. If reconciliation fails, the outcome is `pending` with code `archive`. This signals uncertainty and does not certify a successful write. A synchronous extension can still block the event loop.
