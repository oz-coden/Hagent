# @hargeness/service-runtime

Use `developmentAgent(store, definition, workspace)` to connect a host-owned store, authorized tools and a single active development run. Pass a fresh intent and authenticated identity with each request. Wait for `handle.admitted` before acknowledging a new submission. The result includes the outcome of archiving the response and patch. Close the agent before closing its workspace and store.

The store must commit the terminal event and archived result atomically. A rejected archive is checked against the stored run before reporting `pending` with code `archive`. History summaries include acceptance time, error code, patch availability and operation counts. Check command exit codes separately.
