# Repository guide

- Use Node 24.24+ (24.x) or 26.15+ (26.x) with npm workspaces. Run `npm ci --ignore-scripts`, then `npm run check`.
- Keep the root private. Use strict TypeScript ESM, explicit .js suffixes, root exports, and synchronized package versions with exact internal dependencies.
- Follow [the product design](docs/design.md). Core must remain independent of concrete adapters. Compose features and policy in the host. Imports must have no external effects.
- Test with synthetic model traffic and temporary directories. Never commit credentials, user data, private traces, dist or archives. Keep publication and merge separate from CI.
