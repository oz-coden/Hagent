# @hargeness/tool-workspace

Use `await workspace({root, owner, allow, writable, create, commands, image})` with a trusted manifest on Ubuntu x64. The source tree is imported once through Python 3 and openat2. Expose `tools` to a host with durable recording, authorization and approval. Call `finish(run)` once to collect a UTF-8 Git patch and release that copy.

An empty command map enables editing only. Registered commands require a reviewed, locally installed Docker image ID and successful isolation checks. Each command sees a separate disposable copy. No source is written back to the original checkout.

`inspect_workspace` v2 lists command IDs and file records in manifest order, up to 50 entries per page. Start with `{}` and pass the returned `nextOffset` as `offset` until it is null. Each page includes the current revision. File records contain the path, writable flag and state (unchanged, modified, created or creatable).

## Persistent projects

`project(options)` provides tools, a Git summary, cumulative patch collection and shutdown for a single-owner Linux project. Hold the project's exclusive database lease for its lifetime. Only one run may use the project at a time. The initial file manifest grants read and edit access. Registered command profiles and Git publication are separate grants. See the [Studio configuration](https://github.com/oz-coden/Hargeness/blob/main/docs/studio.md) for data lifetime, isolation and network permissions.
