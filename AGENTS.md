# Repository guide

- Use Node 24.24+ (24.x) or 26.15+ (26.x) and npm workspaces. Install with `npm ci --ignore-scripts`. Build with `npm run build` before running the apps or tests.
- Keep the root private. Only packages under `packages/*` are distribution units. Use TypeScript strict mode and ESM with explicit .js suffixes. Import other packages through their root exports. Keep versions synchronized and pin internal dependencies exactly.
- Core owns the lifecycle, budgets, authorization and start barrier. Providers translate model protocols. Interfaces authenticate, render and request cancellation. Connect them in a host. Keep business operations, secrets and process startup out of imports.
- Use synthetic fixtures. Never send real requests from tests. Do not commit credentials, session keys, private traces, user data, generated dist files or archives.
- Run `npm run check` for product changes. For browser changes install Chromium with `npx --no playwright install chromium --only-shell` and run `npm run test:browser`. Document any platform or service that was not exercised.
- Keep the preview limited to pure tools. Review changes to authority, logging, continuation, accounting or operation ordering against [the runtime invariants](docs/development.md). Include a regression case for changed safety behavior.
- Keep release and merge decisions separate from CI. The repository has no automatic publication workflow.
