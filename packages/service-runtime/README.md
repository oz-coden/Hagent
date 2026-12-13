# @hargeness/service-runtime

Use `developmentAgent(store, definition, workspace)` to connect a host-owned store, authorized tools and a single active development run. Pass a fresh intent and authenticated identity with each request. Wait for `handle.admitted` before acknowledging a new submission. The result includes the outcome of archiving the response and patch. Close the agent before closing its workspace and store.
