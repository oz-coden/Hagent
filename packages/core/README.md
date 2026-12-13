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

For requests with history, provide `authorizeHistory` to recheck access before each model attempt. Only an explicit `true` permits sending the history. A tool that outlives its timeout stops further tool starts in the same run.

The host supplies trusted implementations and access checks. In-process JavaScript is fully trusted. Avoid placing secrets in requests, identifiers or callbacks that render text.
